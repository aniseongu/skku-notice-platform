-- 모집 글은 관리자가 확인한 뒤에 공개한다(2026-12-24 사용자 지시).
--  * 새 글과 수정본은 공개 표를 건드리지 않고 club_pending에만 둔다. 승인 전 내용은 공지 조회·AI 대기열·알림·공유·RSS 어디에도 없다.
--  * 인증된 운영진의 공식 공고는 바로 공개한다(종교·정치 표시에 걸리면 승인 대기). 마감·내리기는 바로 한다.
--  * 앱 사용자는 표를 직접 읽거나 쓰지 못하고 함수로만 다룬다.
begin;
set local lock_timeout = '3s';

create table if not exists public.club_pending (
  id text primary key,                       -- 'review/<번호>'. 새 글이 승인되면 같은 번호가 글 번호가 된다.
  notice_id text references public.platform_notices(id) on delete cascade,  -- 공개 중인 글의 수정본. null이면 새 글
  submitted_by uuid not null references auth.users(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'rejected')),
  reject_reason text check (reject_reason in ('info', 'not_club', 'ad', 'religion_politics', 'other')),
  version int not null default 1,
  official boolean not null default false,
  club_id bigint references public.clubs(id) on delete set null,
  club_name text not null,
  category text not null check (category in ('central', 'college', 'academic', 'federation', 'unknown')),
  deadline timestamptz,
  always_open boolean not null default false,
  apply_url text,
  instagram_url text,
  summary text not null default '',
  story text,
  title text,                                -- 직접 적은 제목. null이면 새 글은 자동 제목, 수정은 제목 유지
  flagged text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists club_pending_notice_idx on public.club_pending (notice_id) where notice_id is not null;
create index if not exists club_pending_user_idx on public.club_pending (submitted_by, updated_at desc);
alter table public.club_pending enable row level security;
revoke all on public.club_pending from public, anon, authenticated;
grant all on public.club_pending to service_role;

alter table public.club_actions drop constraint if exists club_actions_action_check;
alter table public.club_actions add constraint club_actions_action_check
  check (action in ('submit', 'report', 'withdraw', 'op_request', 'op_profile', 'op_post', 'media', 'edit'));

alter table public.club_media add column if not exists pending_id text references public.club_pending(id) on delete set null;
create index if not exists club_media_pending_idx on public.club_media (pending_id);

-- ── 관리자 알림: 확인할 글(대기 번호)과 바로 공개된 공식 글(글 번호) ──
drop trigger if exists club_admin_alert_queue on public.club_submissions;
drop function if exists public.club_admin_alert_queue();
alter table public.club_admin_alerts drop constraint if exists club_admin_alerts_notice_id_fkey;
alter table public.club_admin_alerts drop constraint if exists club_admin_alerts_kind_check;
alter table public.club_admin_alerts add constraint club_admin_alerts_kind_check
  check (kind in ('submitted', 'official', 'flagged', 'pending', 'edit'));

-- 10분 안에 되풀이해 고친 것은 한 번만 알린다.
create or replace function public.club_admin_alert(p_ref text, p_kind text, p_by uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.club_admin_alerts as a (notice_id, kind, submitted_by) values (p_ref, p_kind, p_by)
  on conflict (notice_id) do update set kind = excluded.kind, created_at = statement_timestamp(), mailed_at = null
    where a.created_at < statement_timestamp() - interval '10 minutes';
  if found then
    delete from public.club_admin_push_history where notice_id = p_ref;
  end if;
end $$;

-- ── 올린 사람 알림: 올라갔거나 돌려보냈을 때 ──
create table if not exists public.club_owner_alerts (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  notice_id text,
  title text not null,
  outcome text not null check (outcome in ('approved', 'rejected')),
  created_at timestamptz not null default statement_timestamp()
);
create index if not exists club_owner_alerts_created_idx on public.club_owner_alerts (created_at);
create table if not exists public.club_owner_push_history (
  subscription_id uuid not null,
  user_id uuid not null,
  alert_id bigint not null references public.club_owner_alerts(id) on delete cascade,
  claim_token uuid not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  attempt_count integer not null default 1 check (attempt_count between 1 and 3),
  updated_at timestamptz not null default statement_timestamp(),
  primary key (subscription_id, alert_id),
  foreign key (subscription_id, user_id) references public.user_push_subscriptions(id, user_id) on delete cascade
);
create index if not exists club_owner_push_history_claim_idx on public.club_owner_push_history (claim_token);
alter table public.club_owner_alerts enable row level security;
alter table public.club_owner_push_history enable row level security;
revoke all on public.club_owner_alerts, public.club_owner_push_history from public, anon, authenticated, service_role;

-- ── 입력 검사와 표시 검사(올리기·공식 공고·고치기가 같이 쓴다) ──
create or replace function public.club_pack(
  p_deadline timestamptz, p_always_open boolean, p_apply_url text, p_instagram_url text, p_summary text, p_body text, p_title text,
  p_keep_deadline timestamptz default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare insta text; summary text;
begin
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
  -- 고칠 때 손대지 않은 마감일은 지났어도 그대로 둔다.
  if p_deadline is not null and p_deadline is distinct from p_keep_deadline
     and (p_deadline <= now() or p_deadline > now() + interval '400 days') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if coalesce(p_always_open, false) and p_deadline is not null then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  return jsonb_build_object('deadline', p_deadline, 'always', coalesce(p_always_open, false), 'apply', p_apply_url, 'insta', insta,
    'summary', coalesce(summary, ''), 'story', public.club_story(p_body), 'title', public.club_title(p_title));
end $$;

create or replace function public.club_flag_of(p_name text, p_title text, p_summary text, p_story text, p_club bigint, p_official boolean) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(
    public.club_flag_reason(concat_ws(' ', p_name, p_title, p_summary, p_story,
      (select c.op_summary from public.clubs c where c.id = p_club and p_official))),
    (select c.flagged from public.clubs c where c.id = p_club));
$$;

create or replace function public.club_category_label(p text) returns text
language sql immutable set search_path = '' as $$
  select case p when 'central' then '중앙동아리' when 'college' then '단과대 동아리' when 'academic' then '학회'
                when 'federation' then '연합 동아리' else '동아리' end;
$$;

-- 대기 행을 만들거나 바꾼다. p_id나 p_notice_id가 가리키는 행이 있으면 그 행을 새 버전으로 덮는다.
create or replace function public.club_pending_save(
  p_id text, p_notice_id text, p_user uuid, p_official boolean, p_club bigint, p_name text, p_category text, f jsonb, p_flag text)
returns text language plpgsql security definer set search_path = '' as $$
declare rid text := p_id;
begin
  if rid is null and p_notice_id is not null then
    select id into rid from public.club_pending where notice_id = p_notice_id for update;
  end if;
  rid := coalesce(rid, 'review/' || nextval('public.club_submission_seq'));
  -- 돌려보낸 공식 글의 행을 다시 쓰면 거절된 사진은 떼어 정리 대상으로 둔다(확인 없이 공개되지 않게).
  update public.club_media m set pending_id = null from public.club_pending w
   where w.id = rid and w.status = 'rejected' and w.official and m.pending_id = w.id;
  insert into public.club_pending as p (id, notice_id, submitted_by, official, club_id, club_name, category, deadline, always_open,
                                        apply_url, instagram_url, summary, story, title, flagged)
  values (rid, p_notice_id, p_user, p_official, p_club, p_name, p_category, (f->>'deadline')::timestamptz, (f->>'always')::boolean,
          f->>'apply', f->>'insta', f->>'summary', f->>'story', f->>'title', p_flag)
  on conflict (id) do update set submitted_by = excluded.submitted_by, official = excluded.official, club_id = excluded.club_id,
    club_name = excluded.club_name, category = excluded.category, deadline = excluded.deadline, always_open = excluded.always_open,
    apply_url = excluded.apply_url, instagram_url = excluded.instagram_url, summary = excluded.summary, story = excluded.story,
    title = excluded.title, flagged = excluded.flagged, status = 'pending', reject_reason = null, version = p.version + 1,
    updated_at = now();
  return rid;
end $$;

-- 대기 행을 공개한다(승인, 또는 운영진의 바로 공개). 글 번호를 돌려준다.
create or replace function public.club_publish(p_id text) returns text
language plpgsql security definer set search_path = '' as $$
declare p public.club_pending; nid text; sid text; no text; today date := (now() at time zone 'Asia/Seoul')::date;
  v_body text; v_link text; m record;
begin
  select * into p from public.club_pending where id = p_id for update;
  v_body := concat_ws(E'\n\n', nullif(left(p.summary, 80), ''), p.story);
  if p.notice_id is null then
    no := split_part(p.id, '/', 2);
    sid := case when p.category = 'federation' then 'club-federation' else 'club-campus' end;
    nid := sid || '/' || no;
    v_link := coalesce(p.apply_url, p.instagram_url, 'https://skku-notice-platform.pages.dev/?notice=' || nid);
    insert into public.platform_notices (id, source_id, article_no, title, category, url, posted_on, deadline, first_seen, fetched_at, body)
    values (nid, sid, no, coalesce(p.title, left(p.club_name, 60) || case when p.always_open then ' 상시 모집' else ' 부원 모집' end),
            public.club_category_label(p.category), v_link, today, p.deadline, now(), now(), v_body);
    insert into public.notice_club_meta (notice_id, club_id, category, flagged, apply_url, starts_on, ends_at, always_open,
                                         origin, origin_post_id, instagram_url, official)
    values (nid, p.club_id, p.category, null, p.apply_url, today, p.deadline, p.always_open,
            case when p.official then 'operator' else 'submitted' end, no, p.instagram_url, p.official);
    insert into public.club_submissions (notice_id, submitted_by, name_key, summary, story, club_name)
    values (nid, p.submitted_by, public.club_name_key(p.club_name), p.summary, p.story, p.club_name);
  else
    nid := p.notice_id;
    if v_body = '' and exists (select 1 from public.club_submissions s where s.notice_id = nid and s.summary is null and s.story is null) then
      select n.body into v_body from public.platform_notices n where n.id = nid;
      v_body := coalesce(v_body, '');
    end if;
    update public.club_submissions set summary = p.summary, story = p.story where notice_id = nid;
    update public.notice_club_meta set apply_url = p.apply_url, instagram_url = p.instagram_url, ends_at = p.deadline,
           always_open = p.always_open, flagged = null where notice_id = nid;
    update public.platform_notices n set title = coalesce(p.title, n.title), deadline = p.deadline, fetched_at = now(),
           body = case when v_body <> '' then v_body when jsonb_array_length(coalesce(n.images, '[]'::jsonb)) > 0 then '사진과 함께 올린 모집 글이에요' else '' end,
           url = coalesce(p.apply_url, p.instagram_url, 'https://skku-notice-platform.pages.dev/?notice=' || nid),
           dup_key = case when n.dup_key like 'c:%' then null else n.dup_key end
     where n.id = nid;
  end if;
  -- 확정한 사진을 글에 붙인다. 확정하지 않은 이름은 대기 행이 지워지며 정리 대상이 된다.
  for m in select * from public.club_media c where c.pending_id = p.id and c.confirmed_at is not null order by c.confirmed_at, c.storage_path loop
    perform public.club_media_attach(nid, m.storage_path, m.size_bytes);
    update public.club_media set notice_id = nid, pending_id = null where storage_path = m.storage_path;
  end loop;
  delete from public.club_admin_alerts where notice_id = p.id;
  delete from public.club_pending where id = p.id;
  return nid;
end $$;

create or replace function public.club_media_attach(p_notice_id text, p_path text, p_bytes bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare link text := 'https://club-media.invalid/' || p_path; mime text := case when p_path like '%.webp' then 'image/webp' else 'image/jpeg' end;
begin
  insert into public.platform_notice_media(notice_id, source_url, storage_path, kind, file_name, mime, size_bytes, bucket)
  values (p_notice_id, link, p_path, 'image', case mime when 'image/webp' then 'image.webp' else 'image.jpg' end, mime, p_bytes, 'club-media')
  on conflict (notice_id, source_url) do nothing;
  -- 본문이 비면 AI 대기 조건이 읽을 수 없는 그림의 글자 읽기를 기다리므로 한 줄을 채운다.
  update public.platform_notices
     set images = coalesce(images, '[]'::jsonb) || to_jsonb(link), fetched_at = now(),
         body = case when btrim(coalesce(body, '')) = '' then '사진과 함께 올린 모집 글이에요' else body end
   where id = p_notice_id;
end $$;

-- ── 올리기: 늘 확인 뒤에 공개 ──
drop function if exists public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text, text, text);
create or replace function public.club_submit_recruitment(
  p_club_name text, p_category text, p_deadline timestamptz, p_always_open boolean,
  p_apply_url text, p_instagram_url text, p_summary text, p_body text default null, p_title text default null,
  p_photos boolean default false) returns text
language plpgsql security definer set search_path = '' as $$
declare
  u uuid := auth.uid(); name text; key text; cat text; f jsonb; matched public.clubs; matches int; flag text;
  open_id text; wait_id text; cur record;
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  name := public.club_clean_text(p_club_name);
  if name is null or char_length(name) > 40 or p_club_name ~ '[<>]' then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  cat := coalesce(nullif(btrim(p_category), ''), 'unknown');
  if cat not in ('central', 'college', 'academic', 'federation', 'unknown') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  f := public.club_pack(p_deadline, p_always_open, p_apply_url, p_instagram_url, p_summary, p_body, p_title);
  key := public.club_name_key(name);
  if char_length(key) < 2 then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  perform public.club_rate(u, 'submit', 5);

  select count(*) into matches from public.clubs c
   where c.removed_at is null and char_length(public.club_name_key(c.name)) >= 3 and public.club_name_key(c.name) = key;
  if matches = 1 then
    select * into matched from public.clubs c
     where c.removed_at is null and char_length(public.club_name_key(c.name)) >= 3 and public.club_name_key(c.name) = key;
    cat := case when matched.kind in ('central', 'college', 'academic') then matched.kind else cat end;
  end if;
  flag := public.club_flag_of(name, f->>'title', concat_ws(' ', f->>'summary', f->>'apply', f->>'insta'), f->>'story', matched.id, false);

  -- 같은 사람이 같은 동아리·같은 마감으로 이미 올려 공개 중이면 그 글의 수정본이 된다.
  select n.id into open_id
    from public.platform_notices n
    join public.notice_club_meta m on m.notice_id = n.id
    join public.club_submissions s on s.notice_id = n.id
   where s.submitted_by = u and s.hidden_at is null and not m.official and m.closed_at is null
     and n.source_id in ('club-campus', 'club-federation')
     and (m.ends_at is null or m.ends_at > now())
     and ((matches = 1 and m.club_id = matched.id) or s.name_key = key)
     and ((m.ends_at is null and p_deadline is null and m.always_open = coalesce(p_always_open, false))
          or (m.ends_at is not null and p_deadline is not null
              and (m.ends_at at time zone 'Asia/Seoul')::date = (p_deadline at time zone 'Asia/Seoul')::date))
   order by n.first_seen, n.id limit 1;
  if open_id is not null then
    perform 1 from public.platform_notices where id = open_id for update;
    if f->>'story' is null and f->>'title' is null and not coalesce(p_photos, false) then
      return open_id;
    end if;
    select m.apply_url, m.instagram_url, s.summary, s.story, s.club_name, m.category, m.club_id into cur
      from public.notice_club_meta m join public.club_submissions s on s.notice_id = m.notice_id where m.notice_id = open_id;
    f := f || jsonb_build_object('apply', coalesce(f->>'apply', cur.apply_url), 'insta', coalesce(f->>'insta', cur.instagram_url),
      'summary', coalesce(nullif(f->>'summary', ''), cur.summary, ''), 'story', coalesce(f->>'story', cur.story));
    wait_id := public.club_pending_save(null, open_id, u, false, cur.club_id, coalesce(cur.club_name, name), cur.category, f, flag);
    perform public.club_admin_alert(wait_id, 'edit', u);
    return wait_id;
  end if;

  select p.id into wait_id from public.club_pending p
   where p.submitted_by = u and p.notice_id is null and not p.official and public.club_name_key(p.club_name) = key
     and p.always_open = coalesce(p_always_open, false)
     and (p.deadline at time zone 'Asia/Seoul')::date is not distinct from (p_deadline at time zone 'Asia/Seoul')::date
   order by p.created_at limit 1 for update;
  wait_id := public.club_pending_save(wait_id, null, u, false, matched.id, name, cat, f, flag);
  perform public.club_admin_alert(wait_id, 'pending', u);
  return wait_id;
end $$;

-- ── 공식 공고: 바로 공개. 표시 검사에 걸리면 확인 뒤에 ──
create or replace function public.club_post_official(
  p_club_id bigint, p_deadline timestamptz, p_always_open boolean,
  p_apply_url text, p_instagram_url text, p_summary text, p_body text default null, p_title text default null) returns text
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); club public.clubs; f jsonb; flag text; open_id text; wait_id text; rid text; nid text;
begin
  perform public.club_require_operator(p_club_id);
  select * into club from public.clubs where id = p_club_id and removed_at is null;
  if not found then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  f := public.club_pack(p_deadline, p_always_open, p_apply_url, p_instagram_url, p_summary, p_body, p_title);
  perform public.club_rate(u, 'op_post', 10);
  -- 같은 동아리·같은 마감의 열린 공식 공고는 새로 만들지 않고 고친다(다시 올려도 알림이 또 나가지 않는다).
  select n.id into open_id
    from public.platform_notices n join public.notice_club_meta m on m.notice_id = n.id
   where m.official and m.club_id = p_club_id and m.closed_at is null and n.source_id in ('club-campus', 'club-federation')
     and (m.ends_at is null or m.ends_at > now())
     and ((m.ends_at is null and p_deadline is null and m.always_open = coalesce(p_always_open, false))
          or (m.ends_at is not null and p_deadline is not null
              and (m.ends_at at time zone 'Asia/Seoul')::date = (p_deadline at time zone 'Asia/Seoul')::date))
   order by n.first_seen, n.id limit 1;
  if open_id is not null then
    perform 1 from public.platform_notices where id = open_id for update;
  else
    -- 확인을 기다리거나 돌려보낸 같은 동아리·마감의 공고가 있으면 그 행을 다시 쓴다.
    select p.id into wait_id from public.club_pending p
     where p.official and p.club_id = p_club_id and p.notice_id is null and p.always_open = coalesce(p_always_open, false)
       and (p.deadline at time zone 'Asia/Seoul')::date is not distinct from (p_deadline at time zone 'Asia/Seoul')::date
     order by p.created_at limit 1 for update;
  end if;
  if open_id is not null and f->>'story' is null then
    -- 모집 글을 비워 두고 다시 올리면 앞서 적은 글은 그대로 둔다.
    f := f || jsonb_build_object('story', (select s.story from public.club_submissions s where s.notice_id = open_id));
  end if;
  flag := public.club_flag_of(club.name, f->>'title', concat_ws(' ', f->>'summary', f->>'apply', f->>'insta'), f->>'story', p_club_id, true);
  rid := public.club_pending_save(wait_id, open_id, u, true, p_club_id, club.name,
    case when club.kind in ('central', 'college', 'academic', 'federation') then club.kind else 'unknown' end, f, flag);
  if flag is not null then
    perform public.club_admin_alert(rid, case when open_id is null then 'pending' else 'edit' end, u);
    return rid;
  end if;
  nid := public.club_publish(rid);
  perform public.club_admin_alert(nid, 'official', u);
  perform public.club_audit('post_official', p_club_id, nid, u);
  return nid;
end $$;

-- ── 고치기: 대기 중인 글은 그 자리에서, 공개 중인 글은 수정본으로. 공개 중인 글의 이름·분류는 바꾸지 않는다 ──
create or replace function public.club_edit_post(
  p_ref text, p_club_name text, p_category text, p_deadline timestamptz, p_always_open boolean,
  p_apply_url text, p_instagram_url text, p_summary text, p_body text default null, p_title text default null,
  p_photos boolean default false) returns text
language plpgsql security definer set search_path = '' as $$
declare
  u uuid := auth.uid(); w public.club_pending; cur record; f jsonb; flag text; v_name text; cat text; rid text; nid text; same boolean;
  matched bigint; old_story text; new_story text;
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  if p_ref like 'review/%' then
    perform 1 from public.platform_notices where id = (select c.notice_id from public.club_pending c where c.id = p_ref) for update;
    select * into w from public.club_pending where id = p_ref and submitted_by = u for update;
    if not found then
      raise exception 'club_not_available' using errcode = 'P0001';
    end if;
    if w.official then
      perform public.club_require_operator(w.club_id);
    end if;
    f := public.club_pack(p_deadline, p_always_open, p_apply_url, p_instagram_url, p_summary, p_body, p_title, w.deadline);
    if f->>'title' is null then
      f := f || jsonb_build_object('title', w.title);
    end if;
    v_name := w.club_name; cat := w.category; matched := w.club_id;
    if w.notice_id is null and not w.official then
      v_name := public.club_clean_text(p_club_name);
      cat := coalesce(nullif(btrim(p_category), ''), 'unknown');
      if v_name is null or char_length(v_name) > 40 or p_club_name ~ '[<>]' or char_length(public.club_name_key(v_name)) < 2
         or cat not in ('central', 'college', 'academic', 'federation', 'unknown') then
        raise exception 'club_invalid_input' using errcode = '22023';
      end if;
      if public.club_name_key(v_name) <> public.club_name_key(w.club_name) then
        select case when count(*) = 1 then min(c.id) end into matched from public.clubs c
         where c.removed_at is null and char_length(public.club_name_key(c.name)) >= 3 and public.club_name_key(c.name) = public.club_name_key(v_name);
      end if;
    end if;
    same := w.status = 'pending' and not coalesce(p_photos, false)
      and row(w.club_name, w.category, w.deadline, w.always_open, w.apply_url, w.instagram_url, w.summary, w.story, w.title)
          is not distinct from row(v_name, cat, (f->>'deadline')::timestamptz, (f->>'always')::boolean, f->>'apply', f->>'insta', f->>'summary', f->>'story', f->>'title');
    if same then
      return w.id;
    end if;
    perform public.club_rate(u, 'edit', 20);
    flag := public.club_flag_of(v_name, f->>'title', concat_ws(' ', f->>'summary', f->>'apply', f->>'insta'), f->>'story', matched, w.official);
    rid := public.club_pending_save(w.id, w.notice_id, u, w.official, matched, v_name, cat, f, flag);
    perform public.club_admin_alert(rid, case when w.notice_id is null then 'pending' else 'edit' end, u);
    return rid;
  end if;

  perform 1 from public.platform_notices where id = p_ref for update;
  select n.title, m.club_id, m.category, m.official, m.apply_url, m.instagram_url, m.ends_at, m.always_open, s.summary, s.story, s.club_name, n.body
    into cur
    from public.platform_notices n join public.notice_club_meta m on m.notice_id = n.id
    join public.club_submissions s on s.notice_id = n.id
   where n.id = p_ref and s.submitted_by = u and s.hidden_at is null and m.closed_at is null
     and n.source_id in ('club-campus', 'club-federation');
  if not found then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  if cur.official then
    perform public.club_require_operator(cur.club_id);
  end if;
  f := public.club_pack(p_deadline, p_always_open, p_apply_url, p_instagram_url, p_summary, p_body, p_title, cur.ends_at);
  old_story := cur.story; new_story := f->>'story';
  if cur.summary is null and cur.story is null then
    -- 소개·모집 글 기록이 없는 옛 글은 club_my_posts가 본문을 모집 글로 보여 준다. 그대로거나 비워 보내면 달라진 것이 아니다.
    old_story := nullif(cur.body, '사진과 함께 올린 모집 글이에요');
    if char_length(old_story) <= 3000 then old_story := public.club_story(old_story); end if;
    new_story := coalesce(new_story, old_story);
  end if;
  same := not coalesce(p_photos, false) and coalesce(f->>'title', cur.title) = cur.title
    and row(cur.ends_at, cur.always_open, cur.apply_url, cur.instagram_url, coalesce(cur.summary, ''), old_story)
        is not distinct from row((f->>'deadline')::timestamptz, (f->>'always')::boolean, f->>'apply', f->>'insta', f->>'summary', new_story);
  if same then
    -- 공개 중인 내용으로 되돌렸으면 기다리던 수정본은 없앤다.
    delete from public.club_pending where notice_id = p_ref and submitted_by = u;
    return p_ref;
  end if;
  perform public.club_rate(u, 'edit', 20);
  if f->>'title' = cur.title then
    f := f || jsonb_build_object('title', null);
  end if;
  v_name := coalesce(cur.club_name, (select c.name from public.clubs c where c.id = cur.club_id), '동아리');
  flag := public.club_flag_of(v_name, coalesce(f->>'title', cur.title), concat_ws(' ', f->>'summary', f->>'apply', f->>'insta'), f->>'story', cur.club_id, cur.official);
  rid := public.club_pending_save(null, p_ref, u, cur.official, cur.club_id, v_name, cur.category, f, flag);
  if cur.official and flag is null then   -- 운영진의 사진은 공개된 글에 바로 붙인다
    nid := public.club_publish(rid);
    perform public.club_admin_alert(nid, 'official', u);
    perform public.club_audit('edit_official', cur.club_id, nid, u);
    return nid;
  end if;
  perform public.club_admin_alert(rid, 'edit', u);
  return rid;
end $$;

-- ── 마감·내리기: 바로 ──
create or replace function public.club_withdraw(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid();
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  perform public.club_rate(u, 'withdraw', 20);
  if p_notice_id like 'review/%' then
    delete from public.club_pending where id = p_notice_id and submitted_by = u;
    if not found then
      raise exception 'club_not_available' using errcode = 'P0001';
    end if;
    delete from public.club_admin_alerts where notice_id = p_notice_id;
    return;
  end if;
  if not exists (select 1 from public.club_submissions where notice_id = p_notice_id and submitted_by = u) then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  perform 1 from public.platform_notices where id = p_notice_id for update;
  delete from public.club_pending where notice_id = p_notice_id and submitted_by = u;
  update public.club_submissions set withdrawn_at = coalesce(withdrawn_at, now()) where notice_id = p_notice_id;
  perform public.club_hide(p_notice_id, 'author');
  perform public.club_audit('withdraw', null, p_notice_id, u);
end $$;

-- 확인을 기다리거나 돌려보낸 수정본만 버린다. 공개 중인 글은 그대로다.
create or replace function public.club_cancel_edit(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); rid text;
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  perform 1 from public.platform_notices where id = p_notice_id for update;
  delete from public.club_pending where notice_id = p_notice_id and submitted_by = u returning id into rid;
  if rid is null then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  delete from public.club_admin_alerts where notice_id = rid;
end $$;

create or replace function public.club_close_recruitment(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.notice_club_meta; u uuid := auth.uid();
begin
  select mm.* into m from public.notice_club_meta mm join public.platform_notices n on n.id = mm.notice_id
   where mm.notice_id = p_notice_id and n.source_id in ('club-campus', 'club-federation');
  if not found or u is null then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  if m.official then
    perform public.club_require_operator(m.club_id);
  elsif not exists (select 1 from public.club_submissions s where s.notice_id = p_notice_id and s.submitted_by = u and s.hidden_at is null) then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  if m.closed_at is not null then
    return;
  end if;
  -- 마감한 글의 대기 수정본은 없앤다(나중에 승인돼 "올라갔어요"가 가지 않게).
  perform 1 from public.platform_notices where id = p_notice_id for update;
  delete from public.club_admin_alerts where notice_id in (select w.id from public.club_pending w where w.notice_id = p_notice_id);
  delete from public.club_pending where notice_id = p_notice_id;
  update public.notice_club_meta set closed_at = now(), closed_via = case when m.official then 'operator' else 'author' end
   where notice_id = p_notice_id;
  perform public.club_audit('close', m.club_id, p_notice_id, u);
end $$;

-- ── 내가 올린 글 ──
create or replace function public.club_my_posts()
returns table (ref text, notice_id text, title text, state text, reason text, official boolean, club_name text, category text,
               deadline timestamptz, always_open boolean, apply_url text, instagram_url text, summary text, story text, edit_title text)
language sql stable security definer set search_path = '' as $$
  select * from (
    select w.id, null::text, coalesce(w.title, w.club_name || case when w.always_open then ' 상시 모집' else ' 부원 모집' end),
           case w.status when 'pending' then 'review' else 'rejected' end, w.reject_reason, w.official, w.club_name, w.category,
           w.deadline, w.always_open, w.apply_url, w.instagram_url, w.summary, w.story, w.title
      from public.club_pending w where w.submitted_by = auth.uid() and w.notice_id is null
    union all
    select n.id, n.id, n.title,
           case when m.closed_at is not null or m.ends_at < now() then 'closed' when w.id is null then 'open'
                when w.status = 'pending' then 'edit_review' else 'rejected' end,
           w.reject_reason, m.official, s.club_name, m.category,
           case when w.id is null then m.ends_at else w.deadline end, case when w.id is null then m.always_open else w.always_open end,
           case when w.id is null then m.apply_url else w.apply_url end, case when w.id is null then m.instagram_url else w.instagram_url end,
           coalesce(case when w.id is null then s.summary else w.summary end, ''),
           case when w.id is not null then w.story
                when s.summary is null and s.story is null then nullif(n.body, '사진과 함께 올린 모집 글이에요') else s.story end,
           coalesce(w.title, n.title)
      from public.club_submissions s
      join public.platform_notices n on n.id = s.notice_id
      join public.notice_club_meta m on m.notice_id = n.id
      left join public.club_pending w on w.notice_id = n.id and w.submitted_by = auth.uid()
     where s.submitted_by = auth.uid() and s.hidden_at is null
  ) x limit 60;
$$;

-- ── 관리자: 확인할 글 ──
create or replace function public.admin_list_club_pending()
returns table (ref text, notice_id text, version int, club_name text, category text, official boolean, flagged boolean,
               updated_at timestamptz, next jsonb, prev jsonb, photos int, hidden boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select w.id, w.notice_id, w.version, w.club_name, public.club_category_label(w.category), w.official, w.flagged is not null, w.updated_at,
         jsonb_build_object('title', coalesce(w.title, n.title, w.club_name || case when w.always_open then ' 상시 모집' else ' 부원 모집' end),
           'body', concat_ws(E'\n\n', nullif(w.summary, ''), w.story), 'deadline', w.deadline, 'always_open', w.always_open,
           'apply_url', w.apply_url, 'instagram_url', w.instagram_url),
         case when w.notice_id is not null then jsonb_build_object('title', n.title,
           'body', concat_ws(E'\n\n', nullif(s.summary, ''), s.story), 'deadline', m.ends_at, 'always_open', m.always_open,
           'apply_url', m.apply_url, 'instagram_url', m.instagram_url) end,
         (select count(*)::int from public.club_media c where c.pending_id = w.id and c.confirmed_at is not null),
         w.notice_id is not null and coalesce(n.source_id not in ('club-campus', 'club-federation'), true)
    from public.club_pending w
    left join public.platform_notices n on n.id = w.notice_id
    left join public.notice_club_meta m on m.notice_id = w.notice_id
    left join public.club_submissions s on s.notice_id = w.notice_id
   where w.status = 'pending'
   order by w.updated_at limit 50;
end $$;

create or replace function public.admin_approve_club_post(p_ref text, p_version int) returns text
language plpgsql security definer set search_path = '' as $$
declare w public.club_pending; nid text; actor uuid := auth.uid();
begin
  perform public.admin_require();
  -- 올린 사람의 고치기와 같은 순서(글 → 대기 행)로 잠근다.
  perform 1 from public.platform_notices where id = (select c.notice_id from public.club_pending c where c.id = p_ref) for update;
  select * into w from public.club_pending where id = p_ref for update;
  -- 본 뒤에 내용(사진 포함)이 바뀌었거나 이미 처리했다.
  if not found or w.status <> 'pending' or w.version is distinct from p_version then
    raise exception 'club_changed' using errcode = 'P0001';
  end if;
  if w.deadline <= now() and w.notice_id is null then
    raise exception 'club_deadline_passed' using errcode = 'P0001';
  end if;
  if w.notice_id is not null and not exists (select 1 from public.platform_notices n
       where n.id = w.notice_id and n.source_id in ('club-campus', 'club-federation')) then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  -- 관리자나 마감 작업이 닫은 글의 수정본은 올리지 않는다. 마감일을 늘리는 수정은 아직 닫히지 않은 글에만 된다.
  if exists (select 1 from public.notice_club_meta m
              where m.notice_id = w.notice_id and (m.closed_at is not null or (m.ends_at <= now() and w.deadline <= now()))) then
    raise exception 'club_closed' using errcode = 'P0001';
  end if;
  -- 사진을 올리는 중이면 빠진 채 공개되지 않게 기다린다. 10분 넘게 확정되지 않은 이름은 버려진 것으로 본다.
  if exists (select 1 from public.club_media c where c.pending_id = w.id and c.confirmed_at is null and c.created_at > now() - interval '10 minutes') then
    raise exception 'club_uploading' using errcode = 'P0001';
  end if;
  -- 그사이 운영진이 아니게 됐으면: 새 글은 일반 회원의 글로 올리고, 공개 중인 공식 글의 수정본은 올리지 않는다(돌려보내기만).
  if w.official and not exists (select 1 from public.club_operators o where o.club_id = w.club_id and o.user_id = w.submitted_by) then
    if w.notice_id is not null then
      raise exception 'club_not_operator' using errcode = 'P0001';
    end if;
    update public.club_pending set official = false where id = w.id;
  end if;
  nid := public.club_publish(w.id);
  delete from public.club_admin_alerts where notice_id = p_ref;
  insert into public.club_owner_alerts(user_id, notice_id, title, outcome)
  select w.submitted_by, nid, n.title, 'approved' from public.platform_notices n where n.id = nid;
  perform public.club_audit('approve', w.club_id, nid, actor);
  return nid;
end $$;

create or replace function public.admin_reject_club_post(p_ref text, p_version int, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare w public.club_pending; actor uuid := auth.uid();
begin
  perform public.admin_require();
  if p_reason is null or p_reason not in ('info', 'not_club', 'ad', 'religion_politics', 'other') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  select * into w from public.club_pending where id = p_ref for update;
  if not found or w.status <> 'pending' or w.version is distinct from p_version then
    raise exception 'club_changed' using errcode = 'P0001';
  end if;
  update public.club_pending set status = 'rejected', reject_reason = p_reason, updated_at = now() where id = p_ref;
  delete from public.club_admin_alerts where notice_id = p_ref;
  insert into public.club_owner_alerts(user_id, notice_id, title, outcome)
  values (w.submitted_by, null, coalesce(w.title, w.club_name || ' 모집 글'), 'rejected');
  perform public.club_audit('reject', w.club_id, w.notice_id, actor);
end $$;

-- 최근 7일에 공개된 글(숨기기·다시 보이기용). 확인을 기다리는 글은 admin_list_club_pending이 따로 보여 준다.
drop function if exists public.admin_list_new_club_posts();
create function public.admin_list_new_club_posts()
returns table (notice_id text, title text, club_name text, category text, body text, flagged boolean, hidden boolean, official boolean, created_at timestamptz, restorable boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select s.notice_id, n.title, coalesce(c.name, s.club_name), n.category, left(n.body, 600), m.flagged is not null,
         n.source_id = 'club-flagged', m.official, s.created_at, public.club_restorable(s.notice_id)
    from public.club_submissions s
    join public.platform_notices n on n.id = s.notice_id
    join public.notice_club_meta m on m.notice_id = s.notice_id
    left join public.clubs c on c.id = m.club_id
   where s.created_at >= statement_timestamp() - interval '7 days'
   order by s.created_at desc limit 30;
end $$;

-- ── 알림 워커 ──
create or replace function public.club_admin_alert_posts(p_now timestamptz)
returns table (notice_id text, submitted_by uuid, name text, category text, flagged boolean, kind text, created_at timestamptz, mailed_at timestamptz)
language sql stable security definer set search_path = '' as $$
  -- 표시 검사에 걸린 글은 동아리 이름을 알림에 싣지 않는다.
  select q.notice_id, q.submitted_by, case when w.flagged is not null then '동아리' else w.club_name end,
         public.club_category_label(w.category), w.flagged is not null, q.kind, q.created_at, q.mailed_at
    from public.club_admin_alerts q join public.club_pending w on w.id = q.notice_id and w.status = 'pending'
   where q.created_at >= p_now - interval '24 hours' and q.created_at <= p_now
  union all
  select q.notice_id, q.submitted_by, case when m.flagged is not null then '동아리' else coalesce(c.name, s.club_name, '동아리') end,
         n.category, m.flagged is not null, q.kind, q.created_at, q.mailed_at
    from public.club_admin_alerts q
    join public.platform_notices n on n.id = q.notice_id
    join public.notice_club_meta m on m.notice_id = q.notice_id
    join public.club_submissions s on s.notice_id = q.notice_id and s.hidden_at is null
    left join public.clubs c on c.id = m.club_id
   where q.created_at >= p_now - interval '24 hours' and q.created_at <= p_now;
$$;

create or replace function public.claim_club_admin_alerts(p_now timestamptz default statement_timestamp()) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_pushes jsonb; v_mail jsonb;
begin
  delete from public.club_admin_alerts where created_at < p_now - interval '30 days';
  -- 평소(최근 24시간에 새 글 없음)는 여기서 끝난다.
  if not exists (select 1 from public.club_admin_alerts where created_at >= p_now - interval '24 hours') then
    return jsonb_build_object('pushes', '[]'::jsonb, 'mail', '[]'::jsonb);
  end if;

  with posts as (
    select * from public.club_admin_alert_posts(p_now) p where p.mailed_at is null
  ), due as (
    -- 확인할 글은 올린 사람이 관리자여도 알린다(자기 글도 확인해야 공개된다).
    select d.id as subscription_id, d.user_id, d.endpoint, d.p256dh, d.auth_secret, p.notice_id
      from posts p
      join public.admin_users a on p.kind <> 'official' or a.user_id is distinct from p.submitted_by
      join public.user_push_subscriptions d on d.user_id = a.user_id
      left join public.user_preferences pref on pref.user_id = a.user_id
      left join public.club_admin_push_history h on h.subscription_id = d.id and h.notice_id = p.notice_id
     where not public.push_quiet_now(pref.quiet_start, pref.quiet_end, p_now)
       and (h.notice_id is null or (h.status in ('pending', 'failed') and h.attempt_count < 3
            and h.updated_at < statement_timestamp() - interval '30 minutes'))
  ), token as materialized (
    select t.subscription_id, gen_random_uuid() as claim_token from (select distinct subscription_id from due) t
  ), claimed as (
    insert into public.club_admin_push_history as h (subscription_id, user_id, notice_id, claim_token)
    select due.subscription_id, due.user_id, due.notice_id, token.claim_token from due join token using (subscription_id)
    on conflict (subscription_id, notice_id) do update
      set status = 'pending', attempt_count = h.attempt_count + 1, claim_token = excluded.claim_token, updated_at = statement_timestamp()
      where h.status in ('pending', 'failed') and h.attempt_count < 3 and h.updated_at < statement_timestamp() - interval '30 minutes'
    returning h.subscription_id, h.notice_id, h.claim_token
  ), grouped as (
    select c.claim_token, due.subscription_id, due.user_id, due.endpoint, due.p256dh, due.auth_secret,
           jsonb_agg(jsonb_build_object('notice_id', p.notice_id, 'name', p.name, 'category', p.category, 'flagged', p.flagged, 'kind', p.kind)
                     order by p.created_at, p.notice_id) as posts
      from claimed c
      join due on due.subscription_id = c.subscription_id and due.notice_id = c.notice_id
      join posts p on p.notice_id = c.notice_id
     group by c.claim_token, due.subscription_id, due.user_id, due.endpoint, due.p256dh, due.auth_secret
  )
  select coalesce(jsonb_agg(to_jsonb(grouped)), '[]'::jsonb) into v_pushes from grouped;

  -- 메일: 받을 관리자는 있는데 어느 기기에도 못 보냈고, 남은 기기가 없거나 모두 한 번은 실패한 글.
  select coalesce(jsonb_agg(jsonb_build_object('notice_id', p.notice_id, 'name', p.name, 'category', p.category,
           'flagged', p.flagged, 'kind', p.kind) order by p.created_at, p.notice_id), '[]'::jsonb) into v_mail
    from public.club_admin_alert_posts(p_now) p
   where p.mailed_at is null
     and exists (select 1 from public.admin_users a where p.kind <> 'official' or a.user_id is distinct from p.submitted_by)
     and not exists (select 1 from public.club_admin_push_history h where h.notice_id = p.notice_id and h.status = 'sent')
     and not exists (
       select 1 from public.admin_users a
         join public.user_push_subscriptions d on d.user_id = a.user_id
         left join public.club_admin_push_history h on h.subscription_id = d.id and h.notice_id = p.notice_id
        where (p.kind <> 'official' or a.user_id is distinct from p.submitted_by) and h.status is distinct from 'failed');

  return jsonb_build_object('pushes', v_pushes, 'mail', v_mail);
end $$;

-- 올린 사람 알림. 설정 › 알림의 "내 활동" 두 스위치를 모두 끄면 보내지 않는다.
create or replace function public.claim_club_owner_alerts(p_now timestamptz default statement_timestamp()) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_pushes jsonb;
begin
  delete from public.club_owner_alerts where created_at < p_now - interval '30 days';
  if not exists (select 1 from public.club_owner_alerts where created_at >= p_now - interval '24 hours') then
    return '[]'::jsonb;
  end if;
  with due as (
    select d.id as subscription_id, d.user_id, d.endpoint, d.p256dh, d.auth_secret, a.id as alert_id
      from public.club_owner_alerts a
      join public.user_push_subscriptions d on d.user_id = a.user_id
      left join public.user_preferences pref on pref.user_id = a.user_id
      left join public.club_owner_push_history h on h.subscription_id = d.id and h.alert_id = a.id
     where a.created_at >= p_now - interval '24 hours' and a.created_at <= p_now
       and (coalesce(pref.notify_question_replies, true) or coalesce(pref.notify_team_activity, true))
       and not public.push_quiet_now(pref.quiet_start, pref.quiet_end, p_now)
       and (h.alert_id is null or (h.status in ('pending', 'failed') and h.attempt_count < 3
            and h.updated_at < statement_timestamp() - interval '30 minutes'))
  ), token as materialized (
    select t.alert_id, t.subscription_id, gen_random_uuid() as claim_token from due t
  ), claimed as (
    insert into public.club_owner_push_history as h (subscription_id, user_id, alert_id, claim_token)
    select due.subscription_id, due.user_id, due.alert_id, token.claim_token from due join token using (subscription_id, alert_id)
    on conflict (subscription_id, alert_id) do update
      set status = 'pending', attempt_count = h.attempt_count + 1, claim_token = excluded.claim_token, updated_at = statement_timestamp()
      where h.status in ('pending', 'failed') and h.attempt_count < 3 and h.updated_at < statement_timestamp() - interval '30 minutes'
    returning h.subscription_id, h.alert_id, h.claim_token
  )
  select coalesce(jsonb_agg(jsonb_build_object('claim_token', c.claim_token, 'subscription_id', due.subscription_id, 'user_id', due.user_id,
           'endpoint', due.endpoint, 'p256dh', due.p256dh, 'auth_secret', due.auth_secret,
           'notice_id', a.notice_id, 'title', a.title, 'outcome', a.outcome) order by a.id), '[]'::jsonb) into v_pushes
    from claimed c
    join due on due.subscription_id = c.subscription_id and due.alert_id = c.alert_id
    join public.club_owner_alerts a on a.id = c.alert_id;
  return v_pushes;
end $$;

create or replace function public.mark_club_owner_push(p_claim_token uuid, p_status text) returns void
language sql security definer set search_path = '' as $$
  update public.club_owner_push_history set status = p_status, updated_at = statement_timestamp()
   where claim_token = p_claim_token and status = 'pending' and p_status in ('sent', 'failed');
$$;

-- ── 사진: 학생 글 사진은 대기 행에만 올린다. 공개 글에 바로 붙이는 것은 운영진의 공식 공고뿐 ──
create or replace function public.club_media_can_write(p_notice_id text) returns boolean
language sql stable security definer set search_path = '' as $$
  select case when p_notice_id like 'review/%' then exists (
      select 1 from public.club_pending w where w.id = p_notice_id and w.submitted_by = auth.uid() and w.status = 'pending'
         and (not w.official or public.club_is_operator(w.club_id)))
    else public.club_post_visible(p_notice_id) and exists (
      select 1 from public.notice_club_meta m
       where m.notice_id = p_notice_id and m.official and m.closed_at is null and (m.ends_at is null or m.ends_at > now())
         and not exists (select 1 from public.club_reports r where r.notice_id = p_notice_id)
         and public.club_is_operator(m.club_id))
    end;
$$;

create or replace function public.club_media_visible(p_path text, p_version text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.club_media m
     where m.storage_path = p_path and (m.notice_id is not null or m.pending_id is not null) and m.uploaded_by is not null
       and (m.uploaded_by = auth.uid()
            or (auth.uid() is not null and m.confirmed_at is not null
                and (exists (select 1 from public.admin_users a where a.user_id = auth.uid())
                     or (p_version = m.object_version and public.club_post_visible(m.notice_id))))));
$$;

create or replace function public.admin_club_media(p_notice_id text) returns table (storage_path text, changed boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select m.storage_path, o.version is distinct from m.object_version
    from public.club_media m join storage.objects o on o.bucket_id = 'club-media' and o.name = m.storage_path
   where (m.notice_id = p_notice_id or m.pending_id = p_notice_id) and m.confirmed_at is not null order by m.confirmed_at, m.storage_path;
end $$;

create or replace function public.club_media_uploadable(p_path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.club_media m
     where m.storage_path = p_path and m.uploaded_by = auth.uid()
       and public.club_media_can_write(coalesce(m.pending_id, m.notice_id))
       and m.confirmed_at is null and m.created_at > now() - interval '1 hour');
$$;

-- 글 하나의 사진 수: 대기 행과 그 대상 글을 함께 센다.
create or replace function public.club_media_count(p_id text, p_confirmed_only boolean) returns bigint
language sql stable security definer set search_path = '' as $$
  select count(*) from public.club_media m
   where (m.notice_id = p_id or m.pending_id = p_id
          or m.notice_id = (select w.notice_id from public.club_pending w where w.id = p_id))
     and (m.confirmed_at is not null or (not p_confirmed_only and m.created_at > now() - interval '1 hour'));
$$;

create or replace function public.club_media_reserve(p_notice_id text, p_mime text default 'image/jpeg') returns text
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); path text; waiting boolean := p_notice_id like 'review/%';
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  if p_mime is null or p_mime not in ('image/jpeg', 'image/webp') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if not public.club_media_can_write(p_notice_id) then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('club_media', 0));
  if public.club_media_count(p_notice_id, false) >= 5 then
    raise exception 'club_media_post_full' using errcode = 'P0001';
  end if;
  if (select count(*) from public.club_media
       where uploaded_by = u and confirmed_at is null and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'club_media_pending_full' using errcode = 'P0001';
  end if;
  -- 전체 용량은 실제로 저장된 객체의 크기로 센다. 아직 객체가 없는 이름은 1시간 동안만 최대 크기로 잡는다.
  if (select coalesce(sum(case when o.metadata ->> 'size' ~ '^[0-9]{1,9}$' then (o.metadata ->> 'size')::bigint else 1048576 end), 0)
        from storage.objects o where o.bucket_id = 'club-media')
     + (select count(*) * 1048576 from public.club_media m
         where m.confirmed_at is null and m.created_at > now() - interval '1 hour'
           and not exists (select 1 from storage.objects o where o.bucket_id = 'club-media' and o.name = m.storage_path))
     + 1048576 > 209715200 then
    raise exception 'club_media_full' using errcode = 'P0001';
  end if;
  perform public.club_rate(u, 'media', 20);
  path := 'p-' || replace(gen_random_uuid()::text, '-', '') || case p_mime when 'image/webp' then '.webp' else '.jpg' end;
  insert into public.club_media(storage_path, notice_id, pending_id, uploaded_by)
  values (path, case when waiting then null else p_notice_id end, case when waiting then p_notice_id end, u);
  return path;
end $$;

create or replace function public.club_media_confirm(p_notice_id text, p_path text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  u uuid := auth.uid(); m public.club_media; meta jsonb; bytes bigint; mime text; ver text;
  waiting boolean := p_notice_id like 'review/%';
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  -- 응답을 잃고 다시 부른 경우: 내가 이 글에 이미 확정한 이름이면 성공으로 답한다.
  if exists (select 1 from public.club_media
              where storage_path = p_path and uploaded_by = u and confirmed_at is not null
                and case when waiting then pending_id = p_notice_id else notice_id = p_notice_id end) then
    return;
  end if;
  if waiting then
    perform 1 from public.club_pending where id = p_notice_id for update;
  else
    -- 내리기·관리자 숨김·운영진 취소와 겹치지 않게 잠근다. 기다리는 것은 첫 잠금(글)뿐이고 나머지는 nowait라 교착하지 않는다.
    perform 1 from public.platform_notices where id = p_notice_id for update;
    begin
      perform 1 from public.club_submissions where notice_id = p_notice_id for share nowait;
      perform 1 from public.notice_club_meta where notice_id = p_notice_id for share nowait;
      perform 1 from public.club_operators o
        join public.notice_club_meta t on t.club_id = o.club_id
       where t.notice_id = p_notice_id and t.official and o.user_id = u for share of o nowait;
    exception when lock_not_available then
      raise exception 'club_media_busy' using errcode = 'P0001';
    end;
  end if;
  if not public.club_media_can_write(p_notice_id) then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  select * into m from public.club_media where storage_path = p_path and uploaded_by = u
     and case when waiting then pending_id = p_notice_id else notice_id = p_notice_id end for update;
  if not found then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  if m.confirmed_at is not null then
    return;
  end if;
  -- 발급 1시간 안에만 확정한다. 정리는 2시간부터라 지우는 중인 이름이 확정되지 않는다.
  if m.created_at <= now() - interval '1 hour' then
    raise exception 'club_media_expired' using errcode = 'P0001';
  end if;
  select o.metadata, o.version into meta, ver from storage.objects o where o.bucket_id = 'club-media' and o.name = p_path;
  if not found then
    raise exception 'club_media_missing' using errcode = 'P0001';
  end if;
  bytes := case when meta ->> 'size' ~ '^[0-9]{1,9}$' then (meta ->> 'size')::bigint end;
  mime := case when p_path like '%.webp' then 'image/webp' else 'image/jpeg' end;
  if ver is null or bytes is null or bytes < 1 or bytes > 1048576 or (meta ->> 'mimetype') is distinct from mime then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if public.club_media_count(p_notice_id, true) >= 5 then
    raise exception 'club_media_post_full' using errcode = 'P0001';
  end if;
  update public.club_media set confirmed_at = now(), size_bytes = bytes, object_version = ver where storage_path = p_path;
  if waiting then
    -- 사진이 늘면 새 버전이다(관리자가 보지 못한 사진이 승인되지 않게).
    update public.club_pending set version = version + 1, updated_at = now() where id = p_notice_id;
  else
    perform public.club_media_attach(p_notice_id, p_path, bytes);
  end if;
  -- 객체의 소유자 열에도 올린 사람을 남기지 않는다(권한이 없는 환경이면 건너뛴다).
  begin
    update storage.objects set owner = null, owner_id = null where bucket_id = 'club-media' and name = p_path;
  exception when others then null;
  end;
end $$;

create or replace function public.club_media_stale(m public.club_media) returns boolean
language sql stable security definer set search_path = '' as $$
  select (m.notice_id is null and m.pending_id is null) or m.uploaded_by is null
      or (m.confirmed_at is null and m.created_at < now() - interval '4 hours')
      or exists (select 1 from public.club_submissions s where s.notice_id = m.notice_id and s.hidden_at < now() - interval '7 days')
      or exists (select 1 from public.club_pending w where w.id = m.pending_id and w.status = 'rejected' and w.updated_at < now() - interval '7 days');
$$;

-- ── 권한 ──
revoke all on function public.club_admin_alert(text, text, uuid),
  public.club_pack(timestamptz, boolean, text, text, text, text, text, timestamptz),
  public.club_flag_of(text, text, text, text, bigint, boolean), public.club_category_label(text),
  public.club_pending_save(text, text, uuid, boolean, bigint, text, text, jsonb, text), public.club_publish(text),
  public.club_media_attach(text, text, bigint), public.club_media_count(text, boolean), public.club_admin_alert_posts(timestamptz),
  public.claim_club_admin_alerts(timestamptz), public.claim_club_owner_alerts(timestamptz), public.mark_club_owner_push(uuid, text),
  public.club_media_can_write(text)
  from public, anon, authenticated;
grant execute on function public.claim_club_admin_alerts(timestamptz), public.claim_club_owner_alerts(timestamptz),
  public.mark_club_owner_push(uuid, text), public.club_media_can_write(text) to service_role;
revoke all on function public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text, text, text, boolean),
  public.club_edit_post(text, text, text, timestamptz, boolean, text, text, text, text, text, boolean),
  public.club_my_posts(), public.club_cancel_edit(text), public.admin_list_club_pending(), public.admin_approve_club_post(text, int),
  public.admin_reject_club_post(text, int, text), public.admin_list_new_club_posts() from public, anon;
grant execute on function public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text, text, text, boolean),
  public.club_edit_post(text, text, text, timestamptz, boolean, text, text, text, text, text, boolean),
  public.club_my_posts(), public.club_cancel_edit(text), public.admin_list_club_pending(), public.admin_approve_club_post(text, int),
  public.admin_reject_club_post(text, int, text), public.admin_list_new_club_posts() to authenticated, service_role;

notify pgrst, 'reload schema';
commit;
