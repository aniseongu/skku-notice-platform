-- 동아리 모집 글 직접 올리기에 모집 글 본문과 사진을 더한다(2026-12-24).
--  * club_submit_recruitment에 p_body(선택)를 더한다. 인자 7개로 부르는 옛 웹 번들도 기본값으로 그대로 된다(함수는 하나뿐).
--  * 사진: 비공개 버킷 club-media(jpeg·webp, 파일당 1MiB). 올리는 순서는 서버가 정한다.
--      club_media_reserve(내 글) -> 무작위 32자리 이름 -> Storage insert(그 이름만, 덮어쓰기 없음) -> club_media_confirm.
--    학생 올리기와 운영진 공식 공고가 같은 함수를 쓴다. 공식 글은 올린 운영진 본인이, 자격이 있는 동안에만 붙인다.
--    붙일 수 있는 때: 보이는 중·마감 전·신고 없음. 학생 글은 올리고 1시간 안, 공식 글은 자격 있는 운영진이면 마감 전까지. 확정은 이름 발급 1시간 안.
--    상한: 글당 5장, 사용자당 하루 20회, 전체 200MiB. 올린 사람은 경로·공개 행·객체 소유자 열에 남기지 않는다.
--  * 읽기: 올린 본인, 또는 확정됐고 글이 보이는 상태(club-campus·club-federation, 숨김 아님)일 때 로그인 사용자.
--  * 버려진 객체(확정 안 됨, 글 삭제, 계정 삭제)는 서버 워커가 Storage API로 지운다(club_media_garbage/purged).
begin;
set local lock_timeout = '3s';

-- 1) 버킷(시험용 최소 storage 스키마에는 allowed_mime_types 열이 없을 수 있다)
insert into storage.buckets (id, name, public, file_size_limit)
values ('club-media', 'club-media', false, 1048576)
on conflict (id) do update set public = false, file_size_limit = 1048576;
do $$ begin
  update storage.buckets set allowed_mime_types = array['image/jpeg', 'image/webp'] where id = 'club-media';
exception when undefined_column then null;
end $$;

-- 2) 발급한 이름. 앱 사용자는 직접 읽거나 쓰지 못한다.
create table if not exists public.club_media (
  storage_path text primary key check (storage_path ~ '^p-[a-f0-9]{32}\.(jpg|webp)$'),
  notice_id text references public.platform_notices(id) on delete set null,
  uploaded_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  size_bytes int check (size_bytes between 1 and 1048576),
  object_version text
);
create index if not exists club_media_notice_idx on public.club_media (notice_id);
alter table public.club_media enable row level security;
revoke all on public.club_media from public, anon, authenticated;
grant all on public.club_media to service_role;

alter table public.club_actions drop constraint if exists club_actions_action_check;
alter table public.club_actions add constraint club_actions_action_check
  check (action in ('submit', 'report', 'withdraw', 'op_request', 'op_profile', 'op_post', 'media'));

-- 3) 공개 매핑 행이 어느 버킷인지 구분한다. 기존 행은 login-board-media 그대로다.
alter table public.platform_notice_media add column if not exists bucket text not null default 'login-board-media';
alter table public.platform_notice_media drop constraint if exists platform_notice_media_bucket_check;
alter table public.platform_notice_media add constraint platform_notice_media_bucket_check
  check (bucket in ('login-board-media', 'club-media'));

-- 모집 글 다듬기(학생 올리기·공식 공고 공통). 줄바꿈은 두고 < >는 꺾쇠 모양 글자로 바꾼 뒤 링크·전화·메일을 지운다.
create or replace function public.club_story(p text) returns text
language plpgsql immutable set search_path = '' as $$
declare story text;
begin
  if p is null then return null; end if;
  if char_length(p) > 3000 then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  story := public.club_clean_text(translate(replace(replace(p, E'\r\n', E'\n'), E'\r', E'\n'), '<>', '〈〉'));
  return nullif(btrim(regexp_replace(regexp_replace(coalesce(story, ''), '[ \t]+\n', E'\n', 'g'), '\n{3,}', E'\n\n', 'g'), E' \t\n'), '');
end $$;
-- 한 줄 소개와 모집 글을 따로 남겨 "지난 공고 불러오기"가 나눠 채운다. club_submissions는 앱 사용자가 읽지 못한다.
alter table public.club_submissions add column if not exists summary text;
alter table public.club_submissions add column if not exists story text;
-- 화면에 적는 동아리 이름(관리자 알림이 쓴다. name_key는 비교용으로 다듬은 값이라 그대로 못 쓴다).
alter table public.club_submissions add column if not exists club_name text;

-- 사용자가 쓴 제목: 링크·메일·전화번호는 지우고, < >·줄바꿈·60자 넘는 것은 거절한다. null이면 자동 제목(옛 웹).
create or replace function public.club_title(p text) returns text
language plpgsql immutable set search_path = '' as $$
declare t text;
begin
  if p is null then
    return null;
  end if;
  if char_length(p) > 200 or p ~ E'[<>\n\r\t]' then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  t := btrim(regexp_replace(public.club_clean_text(p), ' {2,}', ' ', 'g'));
  if t is null or t = '' or char_length(t) > 60 then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  return t;
end $$;

-- "남에게 보이는 모집 글" 판단은 이 함수 한 곳에만 둔다(게시판과 숨김 표시). 승인 대기 같은 상태도 여기에 더한다.
create or replace function public.club_post_visible(p_notice_id text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.platform_notices n
      left join public.club_submissions s on s.notice_id = n.id
     where n.id = p_notice_id and n.source_id in ('club-campus', 'club-federation') and s.hidden_at is null);
$$;

-- 사진을 붙일 수 있는 글: 보이는 중, 마감 전, 신고를 받은 적 없음. 학생 글은 올린 본인이 1시간 안에,
-- 공식 글은 지금 그 동아리 운영진이면 마감 전까지(고쳐 올리는 경우). 나중에 붙여 검토를 피하지 못하게 학생 글은 시간을 좁힌다.
create or replace function public.club_media_can_write(p_notice_id text) returns boolean
language sql stable security definer set search_path = '' as $$
  select public.club_post_visible(p_notice_id) and exists (
    select 1 from public.notice_club_meta m
     where m.notice_id = p_notice_id and m.closed_at is null and (m.ends_at is null or m.ends_at > now())
       and not exists (select 1 from public.club_reports r where r.notice_id = p_notice_id)
       and case when m.official then public.club_is_operator(m.club_id)
                else exists (select 1 from public.club_submissions s where s.notice_id = m.notice_id
                              and s.submitted_by = auth.uid() and s.created_at > now() - interval '1 hour') end);
$$;

-- 올린 본인과 검토하는 관리자는 늘, 다른 로그인 사용자는 보이는 글의 확정 사진이 확정 때 그 객체 그대로일 때만.
-- 객체의 버전은 호출한 쪽이 넘긴다(저장소 정책 안에서 storage.objects를 다시 읽지 않는다).
create or replace function public.club_media_visible(p_path text, p_version text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.club_media m
     where m.storage_path = p_path and m.notice_id is not null and m.uploaded_by is not null
       and (m.uploaded_by = auth.uid()
            or (auth.uid() is not null and m.confirmed_at is not null
                and (exists (select 1 from public.admin_users a where a.user_id = auth.uid())
                     or (p_version = m.object_version and public.club_post_visible(m.notice_id))))));
$$;

-- 공개 표(platform_notice_media)의 행 정책용: 지금 객체의 버전으로 같은 판단을 한다.
create or replace function public.club_media_visible(p_path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from storage.objects o
    where o.bucket_id = 'club-media' and o.name = p_path and public.club_media_visible(o.name, o.version));
$$;

-- 관리자 사진 보기: 확정한 사진과, 확정 뒤 바뀌었는지.
create or replace function public.admin_club_media(p_notice_id text) returns table (storage_path text, changed boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select m.storage_path, o.version is distinct from m.object_version
    from public.club_media m join storage.objects o on o.bucket_id = 'club-media' and o.name = m.storage_path
   where m.notice_id = p_notice_id and m.confirmed_at is not null order by m.confirmed_at, m.storage_path;
end $$;

create or replace function public.club_media_uploadable(p_path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.club_media m
     where m.storage_path = p_path and m.uploaded_by = auth.uid() and public.club_media_can_write(m.notice_id)
       and m.confirmed_at is null and m.created_at > now() - interval '1 hour');
$$;

drop policy if exists login_board_media_read on public.platform_notice_media;
create policy login_board_media_read on public.platform_notice_media for select to authenticated
using (bucket = 'login-board-media' or public.club_media_visible(storage_path));

drop policy if exists club_media_read on storage.objects;
create policy club_media_read on storage.objects for select to authenticated
using (bucket_id = 'club-media' and public.club_media_visible(name, version));
drop policy if exists club_media_insert on storage.objects;
create policy club_media_insert on storage.objects for insert to authenticated
with check (bucket_id = 'club-media' and public.club_media_uploadable(name));
-- update·delete 정책은 두지 않는다(덮어쓰기·삭제 불가).

-- 4) 이름 발급
create or replace function public.club_media_reserve(p_notice_id text, p_mime text default 'image/jpeg') returns text
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); path text;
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
  if (select count(*) from public.club_media
       where notice_id = p_notice_id and (confirmed_at is not null or created_at > now() - interval '1 hour')) >= 5 then
    raise exception 'club_media_post_full' using errcode = 'P0001';
  end if;
  if (select count(*) from public.club_media
       where uploaded_by = u and confirmed_at is null and created_at > now() - interval '1 hour') >= 5 then
    raise exception 'club_media_pending_full' using errcode = 'P0001';
  end if;
  -- 전체 용량은 실제로 저장된 객체의 크기로 센다(올리고 확정하지 않은 사진도 지울 때까지 포함).
  -- 아직 객체가 없는 이름은 1시간 동안만 최대 크기로 잡아, 예약만으로 전체 용량을 막지 못하게 한다.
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
  insert into public.club_media(storage_path, notice_id, uploaded_by) values (path, p_notice_id, u);
  return path;
end $$;

-- 5) 확정: 실제 객체의 존재·크기·형식을 확인하고 글에 붙인다.
create or replace function public.club_media_confirm(p_notice_id text, p_path text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  u uuid := auth.uid();
  m public.club_media;
  meta jsonb;
  bytes bigint;
  mime text;
  link text;
  ver text;
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  -- 응답을 잃고 다시 부른 경우: 내가 이 글에 이미 확정한 이름이면 성공으로 답한다.
  if exists (select 1 from public.club_media
              where storage_path = p_path and notice_id = p_notice_id and uploaded_by = u and confirmed_at is not null) then
    return;
  end if;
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
  if not public.club_media_can_write(p_notice_id) then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  select * into m from public.club_media where storage_path = p_path and notice_id = p_notice_id and uploaded_by = u for update;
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
  if (select count(*) from public.club_media where notice_id = p_notice_id and confirmed_at is not null) >= 5 then
    raise exception 'club_media_post_full' using errcode = 'P0001';
  end if;
  -- 실제로 열리지 않는 주소다. 웹은 매핑(서명 주소)이 있을 때만 그림을 요청한다.
  link := 'https://club-media.invalid/' || p_path;
  insert into public.platform_notice_media(notice_id, source_url, storage_path, kind, file_name, mime, size_bytes, bucket)
  values (p_notice_id, link, p_path, 'image', case mime when 'image/webp' then 'image.webp' else 'image.jpg' end, mime, bytes, 'club-media')
  on conflict (notice_id, source_url) do nothing;
  -- 본문이 비면 AI 대기 조건이 읽을 수 없는 그림의 글자 읽기를 기다리므로 한 줄을 채운다.
  update public.platform_notices
     set images = coalesce(images, '[]'::jsonb) || to_jsonb(link), fetched_at = now(),
         body = case when btrim(coalesce(body, '')) = '' then '사진과 함께 올린 모집 글이에요' else body end
   where id = p_notice_id;
  update public.club_media set confirmed_at = now(), size_bytes = bytes, object_version = ver where storage_path = p_path;
  -- 객체의 소유자 열에도 올린 사람을 남기지 않는다(권한이 없는 환경이면 건너뛴다).
  begin
    update storage.objects set owner = null, owner_id = null where bucket_id = 'club-media' and name = p_path;
  exception when others then null;
  end;
end $$;

-- 확정 전 객체의 소유자가 남아 있으면 Supabase가 계정 삭제를 막을 수 있어, 삭제 직전에 지운다.
create or replace function public.club_media_release_owner() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  begin
    update storage.objects set owner = null, owner_id = null where bucket_id = 'club-media' and owner_id = old.id::text;
  exception when others then null;
  end;
  return old;
end $$;
drop trigger if exists club_media_release_owner on auth.users;
create trigger club_media_release_owner before delete on auth.users
  for each row execute function public.club_media_release_owner();

-- 6) 정리 대상(서버 워커 전용). 객체는 SQL로 지우지 않고 Storage API로 지운 뒤 purged를 부른다.
-- 확정 안 된 이름은 4시간 뒤: 1시간 안에 받은 서명 업로드 주소(2시간 유효)가 모두 끝난 뒤에 지워 주인 없는 객체가 남지 않게 한다.
-- 내리거나 숨긴 지 7일이 지난 글의 사진도 지운다(그 뒤에 되살리면 글만 돌아온다).
create or replace function public.club_media_stale(m public.club_media) returns boolean
language sql stable security definer set search_path = '' as $$
  select m.notice_id is null or m.uploaded_by is null
      or (m.confirmed_at is null and m.created_at < now() - interval '4 hours')
      or exists (select 1 from public.club_submissions s where s.notice_id = m.notice_id and s.hidden_at < now() - interval '7 days');
$$;

create or replace function public.club_media_garbage(p_limit int default 500) returns setof text
language sql stable security definer set search_path = '' as $$
  select m.storage_path from public.club_media m where public.club_media_stale(m)
   order by m.created_at limit least(greatest(coalesce(p_limit, 0), 0), 500);
$$;

create or replace function public.club_media_purged(p_paths text[]) returns int
language plpgsql security definer set search_path = '' as $$
declare gone text[]; links text[];
begin
  select coalesce(array_agg(m.storage_path), '{}') into gone from public.club_media m
   where m.storage_path = any(p_paths) and public.club_media_stale(m);
  select coalesce(array_agg('https://club-media.invalid/' || x), '{}') into links from unnest(gone) x;
  update public.platform_notices n
     set images = coalesce((select jsonb_agg(e.value order by e.ord) from jsonb_array_elements(n.images) with ordinality e(value, ord)
                             where not (e.value #>> '{}' = any(links))), '[]'::jsonb), fetched_at = now()
   where n.id in (select p.notice_id from public.platform_notice_media p where p.bucket = 'club-media' and p.storage_path = any(gone));
  delete from public.platform_notice_media where bucket = 'club-media' and storage_path = any(gone);
  delete from public.club_media where storage_path = any(gone);
  return cardinality(gone);
end $$;

-- 7) 올리기에 모집 글을 더한다. 7개 인자 함수를 지우고 하나만 둔다(PostgREST가 모호해지지 않게).
drop function if exists public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text);
drop function if exists public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text, text);
create or replace function public.club_submit_recruitment(
  p_club_name text, p_category text, p_deadline timestamptz, p_always_open boolean,
  p_apply_url text, p_instagram_url text, p_summary text, p_body text default null, p_title text default null) returns text
language plpgsql security definer set search_path = '' as $$
declare
  u uuid := auth.uid();
  v_title text;
  name text;
  key text;
  summary text;
  cat text;
  insta text;
  matched public.clubs;
  matches int;
  flag text;
  sid text;
  nid text;
  no bigint;
  label text;
  title text;
  link text;
  open_id text;
  story text;
  v_summary text;
  v_story text;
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
  if p_apply_url is not null and not public.club_apply_url_ok(p_apply_url) then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  insta := null;
  if p_instagram_url is not null then
    if p_instagram_url !~ '^https://www\.instagram\.com/(p|reel)/[A-Za-z0-9_-]{5,30}/?$' then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
    insta := regexp_replace(p_instagram_url, '/?$', '/');
  end if;
  summary := null;
  if p_summary is not null then
    if char_length(p_summary) > 400 or p_summary ~ '[<>]' then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
    summary := regexp_replace(public.club_clean_text(p_summary), '\s+', ' ', 'g');
    if summary is not null and char_length(summary) > 80 then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
  end if;
  story := public.club_story(p_body);   -- 모집 글(선택)
  v_title := public.club_title(p_title);
  if p_deadline is not null and (p_deadline <= now() or p_deadline > now() + interval '400 days') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if coalesce(p_always_open, false) and p_deadline is not null then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  key := public.club_name_key(name);
  if char_length(key) < 2 then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;

  v_summary := coalesce(summary, '');
  v_story := story;
  perform public.club_rate(u, 'submit', 5);

  select count(*) into matches from public.clubs c
   where c.removed_at is null and char_length(public.club_name_key(c.name)) >= 3 and public.club_name_key(c.name) = key;
  if matches = 1 then
    select * into matched from public.clubs c
     where c.removed_at is null and char_length(public.club_name_key(c.name)) >= 3 and public.club_name_key(c.name) = key;
    cat := case when matched.kind in ('central', 'college', 'academic') then matched.kind else cat end;
  end if;
  flag := coalesce(public.club_flag_reason(name || ' ' || coalesce(v_title, '') || ' ' || coalesce(summary, '') || ' ' || coalesce(story, '')), matched.flagged);

  -- 같은 사람이 같은 동아리·같은 마감으로 이미 올린 열린 모집만 합친다. 다른 사람의 글·블로그 글과는 합치지 않는다
  -- (먼저 올린 사람이 가짜 링크로 자리를 차지하지 못하게).
  select n.id into open_id
    from public.platform_notices n
    join public.notice_club_meta m on m.notice_id = n.id
    join public.club_submissions s on s.notice_id = n.id
   where s.submitted_by = u and s.hidden_at is null
     and n.source_id in ('club-campus', 'club-federation')
     and (m.ends_at is null or m.ends_at > now())
     and ((matches = 1 and m.club_id = matched.id) or s.name_key = key)
     and ((m.ends_at is null and p_deadline is null and m.always_open = coalesce(p_always_open, false))
          or (m.ends_at is not null and p_deadline is not null
              and (m.ends_at at time zone 'Asia/Seoul')::date = (p_deadline at time zone 'Asia/Seoul')::date))
   order by n.first_seen, n.id limit 1;
  if open_id is not null then
    -- 같은 모집을 다시 올리면 글은 늘리지 않고, 새로 적은 제목·모집 글만 바꾼다(표시 검사에 걸리면 숨김 게시판으로).
    if story is not null or v_title is not null then
      update public.platform_notices p
         set title = coalesce(v_title, p.title),
             body = case when story is null then body else concat_ws(E'\n\n', nullif(summary, ''), story) end, fetched_at = now(),
             source_id = case when flag is not null then 'club-flagged' else source_id end
       where id = open_id;
      if story is not null then
        update public.club_submissions set summary = v_summary, story = v_story where notice_id = open_id;
      end if;
      if flag is not null then
        update public.notice_club_meta set flagged = flag where notice_id = open_id;
      end if;
    end if;
    return open_id;
  end if;

  sid := case when flag is not null then 'club-flagged' when cat = 'federation' then 'club-federation' else 'club-campus' end;
  label := case cat when 'central' then '중앙동아리' when 'college' then '단과대 동아리'
                    when 'academic' then '학회' when 'federation' then '연합 동아리' else '동아리' end;
  no := nextval('public.club_submission_seq');
  nid := sid || '/' || no;
  title := coalesce(v_title, name || case when coalesce(p_always_open, false) then ' 상시 모집' else ' 부원 모집' end);
  link := coalesce(p_apply_url, insta, 'https://skku-notice-platform.pages.dev/?notice=' || nid);
  insert into public.platform_notices (id, source_id, article_no, title, category, url, posted_on, deadline, first_seen, fetched_at, body)
  values (nid, sid, no::text, title, label, link, (now() at time zone 'Asia/Seoul')::date, p_deadline, now(), now(),
          concat_ws(E'\n\n', nullif(left(coalesce(summary, ''), 80), ''), story));
  insert into public.notice_club_meta (notice_id, club_id, category, flagged, apply_url, starts_on, ends_at, always_open,
                                       origin, origin_post_id, instagram_url)
  values (nid, matched.id, cat, flag, p_apply_url, (now() at time zone 'Asia/Seoul')::date, p_deadline,
          coalesce(p_always_open, false), 'submitted', no::text, insta);
  insert into public.club_submissions (notice_id, submitted_by, name_key, summary, story, club_name) values (nid, u, key, v_summary, v_story, name);
  return nid;
end $$;


-- 8) 공식 공고에도 모집 글을 더한다(6개 인자 호출은 기본값으로 그대로 된다).
drop function if exists public.club_post_official(bigint, timestamptz, boolean, text, text, text);
drop function if exists public.club_post_official(bigint, timestamptz, boolean, text, text, text, text);
create or replace function public.club_post_official(
  p_club_id bigint, p_deadline timestamptz, p_always_open boolean,
  p_apply_url text, p_instagram_url text, p_summary text, p_body text default null, p_title text default null) returns text
language plpgsql security definer set search_path = '' as $$
declare
  u uuid := auth.uid();
  v_title text;
  club public.clubs;
  insta text := null;
  summary text := null;
  flag text;
  sid text; nid text; no bigint; label text; open_id text; link text; today date; v_story text; v_summary text;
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
  v_story := public.club_story(p_body);
  v_title := public.club_title(p_title);
  v_summary := coalesce(summary, '');
  perform public.club_rate(u, 'op_post', 10);
  flag := coalesce(public.club_flag_reason(club.name || ' ' || coalesce(club.op_summary, '') || ' ' || coalesce(v_title, '') || ' ' || coalesce(summary, '')), club.flagged);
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
    -- 모집 글을 비워 두고 다시 올리면 앞서 적은 글은 그대로 둔다.
    v_story := coalesce(v_story, (select s.story from public.club_submissions s where s.notice_id = open_id));
    flag := coalesce(flag, public.club_flag_reason(coalesce(v_story, '')));
    update public.club_submissions set summary = v_summary, story = v_story where notice_id = open_id;
    update public.notice_club_meta set apply_url = p_apply_url, instagram_url = insta, ends_at = p_deadline,
           always_open = coalesce(p_always_open, false) where notice_id = open_id;
    update public.platform_notices set deadline = p_deadline, title = coalesce(v_title, title), body = coalesce(nullif(concat_ws(E'\n\n', nullif(left(coalesce(summary, ''), 80), ''), v_story), ''),
                           case when jsonb_array_length(coalesce(images, '[]'::jsonb)) > 0 then '사진과 함께 올린 모집 글이에요' else '' end), fetched_at = now(),
           url = coalesce(link, url) where id = open_id;
    if flag is not null then
      update public.notice_club_meta set flagged = flag where notice_id = open_id;
      perform public.club_hide(open_id, 'flag');
    end if;
    perform public.club_audit('post_official', p_club_id, open_id, u);
    return open_id;
  end if;

  flag := coalesce(flag, public.club_flag_reason(coalesce(v_story, '')));
  sid := case when flag is not null then 'club-flagged' when club.kind = 'federation' then 'club-federation' else 'club-campus' end;
  label := case club.kind when 'central' then '중앙동아리' when 'college' then '단과대 동아리'
                          when 'academic' then '학회' when 'federation' then '연합 동아리' else '동아리' end;
  no := nextval('public.club_submission_seq');
  nid := sid || '/' || no;
  insert into public.platform_notices (id, source_id, article_no, title, category, url, posted_on, deadline, first_seen, fetched_at, body)
  values (nid, sid, no::text, coalesce(v_title, left(club.name, 60) || case when coalesce(p_always_open, false) then ' 상시 모집' else ' 부원 모집' end),
          label, coalesce(link, 'https://skku-notice-platform.pages.dev/?notice=' || nid), today, p_deadline, now(), now(),
          concat_ws(E'\n\n', nullif(left(coalesce(summary, ''), 80), ''), v_story));
  insert into public.notice_club_meta (notice_id, club_id, category, flagged, apply_url, starts_on, ends_at, always_open,
                                       origin, origin_post_id, instagram_url, official)
  values (nid, p_club_id, club.kind, flag, p_apply_url, today, p_deadline, coalesce(p_always_open, false),
          'operator', no::text, insta, true);
  insert into public.club_submissions (notice_id, submitted_by, name_key, summary, story, club_name)
  values (nid, u, public.club_name_key(club.name), coalesce(summary, ''), v_story, club.name);
  perform public.club_audit('post_official', p_club_id, nid, u);
  return nid;
end $$;

-- 지난 공고 불러오기: 한 줄 소개와 모집 글을 나눠 돌려준다.
drop function if exists public.club_last_post(bigint);
create function public.club_last_post(p_club_id bigint)
returns table (apply_url text, instagram_url text, summary text, always_open boolean, posted_on date, body text, title text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.club_require_operator(p_club_id);
  return query
  select m.apply_url, m.instagram_url, coalesce(s.summary, left(n.body, 80)), m.always_open, n.posted_on, s.story, n.title
    from public.notice_club_meta m join public.platform_notices n on n.id = m.notice_id
    left join public.club_submissions s on s.notice_id = n.id
   where m.club_id = p_club_id and m.official order by n.first_seen desc limit 1;
end $$;

revoke all on function public.club_post_official(bigint, timestamptz, boolean, text, text, text, text, text), public.club_last_post(bigint) from public, anon;
grant execute on function public.club_post_official(bigint, timestamptz, boolean, text, text, text, text, text), public.club_last_post(bigint) to authenticated, service_role;
revoke all on function public.club_title(text), public.club_story(text), public.club_media_can_write(text), public.club_post_visible(text) from public, anon, authenticated;
grant execute on function public.club_title(text), public.club_story(text), public.club_media_can_write(text), public.club_post_visible(text) to service_role;
revoke all on function public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text, text, text) from public, anon;
grant execute on function public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text, text, text) to authenticated, service_role;
revoke all on function public.club_media_visible(text), public.club_media_visible(text, text), public.admin_club_media(text), public.club_media_uploadable(text), public.club_media_reserve(text, text),
  public.club_media_confirm(text, text) from public, anon;
grant execute on function public.club_media_visible(text), public.club_media_visible(text, text), public.admin_club_media(text), public.club_media_uploadable(text), public.club_media_reserve(text, text),
  public.club_media_confirm(text, text) to authenticated, service_role;
revoke all on function public.club_media_release_owner() from public, anon, authenticated;
revoke all on function public.club_media_garbage(int), public.club_media_purged(text[]), public.club_media_stale(public.club_media) from public, anon, authenticated;
grant execute on function public.club_media_garbage(int), public.club_media_purged(text[]), public.club_media_stale(public.club_media) to service_role;

notify pgrst, 'reload schema';
commit;
