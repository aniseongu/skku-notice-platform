-- 공지 댓글(2026-12-23 사용자 결정): 후기·질문 대신 댓글 하나. 저장은 qe_posts(kind='question')를 그대로 쓴다.
--  * 이름은 글마다 고정된 익명 번호. 동아리 모집 글은 올린 사람이 '글쓴이', 승인된 운영진이 '운영진'이다.
--    표시는 쓴 시점에 author_role(운영진은 동아리 author_club_id도)로 남긴다(나중에 운영진이 돼도 예전 익명 댓글이 드러나지 않게).
--    글의 동아리·작성자가 바뀌면 '이전 운영진'·'이전 글쓴이'로 보이고 고칠 수 없다. 익명 번호로는 바꾸지 않는다.
--  * 볼 수 없는 공지(club-flagged, 로그인 RLS와 같은 기준)는 읽기·쓰기 모두 안 된다.
--  * 신원이 이어지지 않게: 익명 번호는 익명으로 쓸 때만 받고, 차단은 그 공지(운영진이면 그 동아리) 안에서
--    표시 있는 댓글과 익명 댓글을 따로 막는다. 운영진 자격이 끝나면 운영진 댓글은 지우기만 된다.
--  * 새 글은 사용자당 분당 2개. 답글 알림은 기존 경로, 동아리 글의 새 댓글은 글쓴이·운영진에게도 보낸다.
--  * 표시(글쓴이·운영진)는 화면이 보고 있다고 보낸 값과 같을 때만 붙는다. 다르면 qe_role_changed.
--  * 지우거나 숨긴 댓글에 남의 답글이 있으면 본문·이름 없는 빈 자리만 남긴다. 계정 삭제도 같다.
--  * 새 후기 쓰기는 닫는다. 동아리 글의 새 댓글 알림은 기기·글당 1시간 1번, 하루 5번.
-- 예전 웹·워커 호환: 함수 이름과 기존 반환 열은 바꾸지 않는다.
begin;
set local lock_timeout = '3s';

alter table public.qe_posts add column if not exists author_role text check (author_role in ('writer', 'operator'));
-- 계정을 지워도 남의 답글이 남게, 지운 사람의 글은 내용과 계정을 뺀 빈 자리로 바꾼다.
alter table public.qe_posts alter column user_id drop not null;
alter table public.qe_posts drop constraint if exists qe_posts_user_id_fkey;
alter table public.qe_posts add constraint qe_posts_user_id_fkey
  foreign key (user_id) references auth.users(id) on delete set null;
create or replace function public.qe_scrub_orphan() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.deleted_at := coalesce(old.deleted_at, now());
  new.body := case when new.kind = 'question' then '-' end;
  new.author_role := null;
  new.author_club_id := null;
  delete from public.qe_reports where post_id = old.id;
  return new;
end $$;
drop trigger if exists qe_posts_scrub_orphan on public.qe_posts;
create trigger qe_posts_scrub_orphan before update of user_id on public.qe_posts
  for each row when (old.user_id is not null and new.user_id is null) execute function public.qe_scrub_orphan();

-- 30일 지난 지운 글: 살아 있는 답글이 있으면 본문·계정만 비우고(빈 자리), 없으면 지운다.
create or replace function public.qe_purge() returns int
language plpgsql security definer set search_path = '' as $$
declare deleted_count int;
begin
  update public.qe_posts p set user_id = null
    where p.deleted_at < now() - interval '30 days' and p.user_id is not null
      and exists (select 1 from public.qe_posts r where r.parent_id = p.id and r.deleted_at is null);
  delete from public.qe_posts p where p.deleted_at < now() - interval '30 days'
    and not exists (select 1 from public.qe_posts r where r.parent_id = p.id and r.deleted_at is null);
  get diagnostics deleted_count = row_count;
  delete from public.qe_actions where at < now() - interval '2 days';
  return deleted_count;
end $$;

-- 검사 전에 NFKC로 맞춘다(전각 숫자·기호로 연락처를 적는 것). scheme 없는 주소도 막는다. 저장은 쓴 그대로다.
create or replace function public.qe_checked_body(p_body text, p_required boolean) returns text
language plpgsql immutable security definer set search_path = '' as $$
declare
  blanks constant text := U&' \000A\00A0\115F\1160\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\2800\3000\3164\FFA0';
  normalized text := replace(replace(replace(p_body, E'\r\n', E'\n'), E'\r', E'\n'), E'\t', ' ');
  cleaned text := nullif(btrim(normalized, blanks), '');
begin
  if char_length(normalized) > 500 or (p_required and cleaned is null) then
    raise exception 'qe_invalid_input' using errcode = '22023';
  end if;
  -- PostgreSQL text cannot contain U+0000. Newlines survive normalization.
  if normalized collate "C" ~ U&'[\0001-\0009\000B-\001F\007F-\009F\00AD\200B-\200F\202A-\202E\2060\2066-\2069\FEFF]'
    or normalize(normalized, NFKC) collate "C" ~* (
      '([<>＜＞]|&(#|lt;|gt;)|(https?|javascript|data|vbscript|file|mailto)[' || blanks || ']*:'
      || '|[a-z][a-z0-9+.-]*://|www[.]|[a-z0-9_.+%-]+@[a-z0-9.-]+'
      || '|[a-z0-9-]+[.](com|net|org|kr|io|me|ly|gg|gle|link|to|xyz|site|so|page|shop|app)/'
      || '|[a-z0-9-]+[.](com|kr)([^a-z0-9-]|$)'
      || '|01[016789][ .-]?[0-9]{3,4}[ .-]?[0-9]{4}|시발|씨발|병신)'
    ) then
    raise exception 'qe_unsafe_text' using errcode = '22023';
  end if;
  -- Format characters such as variation selectors can accompany visible text,
  -- but cannot make an otherwise blank body count as content.
  if cleaned collate "C" ~ ('^[' || blanks
    || U&'\034F\17B4\17B5\180B-\180F\2061-\2065\206A-\206F\FE00-\FE0F\FFF0-\FFF8\+01BCA0-\+01BCA3\+01D173-\+01D17A\+0E0000-\+0E0FFF]+$') then
    if p_required then raise exception 'qe_invalid_input' using errcode = '22023'; end if;
    return null;
  end if;
  return cleaned;
end $$;

-- 동아리를 지워도 차단 범위와 표시가 유지되게 참조 제약을 두지 않는다(identity 값은 다시 쓰이지 않는다).
alter table public.qe_posts add column if not exists author_club_id bigint;

create or replace function public.qe_notice_open(p_notice_id text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.platform_notices where id = p_notice_id and source_id <> 'club-flagged');
$$;

-- 글의 주인(글쓴이·운영진) 판정은 여기 한 곳이다. 비로그인 글쓴이를 붙일 때도 여기에 더한다. 한 사람은 한 줄, 운영진이 먼저다.
create or replace function public.qe_notice_owners(p_notice_id text) returns table (user_id uuid, role text)
language sql stable security definer set search_path = '' as $$
  select o.user_id, 'operator'::text
    from public.notice_club_meta m join public.club_operators o on o.club_id = m.club_id
    where m.notice_id = p_notice_id
  union all
  select s.submitted_by, 'writer'::text
    from public.club_submissions s
    where s.notice_id = p_notice_id and not exists (
      select 1 from public.notice_club_meta m join public.club_operators o on o.club_id = m.club_id
      where m.notice_id = p_notice_id and o.user_id = s.submitted_by);
$$;

create or replace function public.qe_author_role(p_user uuid, p_notice_id text) returns text
language sql stable security definer set search_path = '' as $$
  select w.role from public.qe_notice_owners(p_notice_id) w where w.user_id = p_user limit 1;
$$;

-- 사용자 잠금 안에서 세므로 동시에 여러 번 보내도 분당 한도를 넘지 못한다.
create or replace function public.qe_rate(p_user uuid, p_action text, p_day_limit int) returns void
language plpgsql security definer set search_path = '' as $$
declare action_time timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('qe_user:' || p_user::text, 0));
  action_time := clock_timestamp();
  if (select count(*) from public.qe_actions where user_id = p_user and at > action_time - interval '1 minute') >= 10
    or (p_action = 'create' and (select count(*) from public.qe_actions
      where user_id = p_user and action = 'create' and at > action_time - interval '1 minute') >= 2)
    or (select count(*) from public.qe_actions
      where user_id = p_user and action = p_action and at > action_time - interval '1 day') >= p_day_limit then
    raise exception 'qe_rate_limited' using errcode = 'P0001';
  end if;
  if p_action = 'create' and (select count(*) from public.qe_posts where user_id = p_user and deleted_at is null) >= 100 then
    raise exception 'qe_limit_reached' using errcode = 'P0001';
  end if;
  insert into public.qe_actions(user_id, action, at) values (p_user, p_action, action_time);
end $$;

-- 차단이 신원 확인 창구가 되지 않게 범위를 나눈다. 익명 n:<공지>, 글쓴이 w:<공지>, 운영진 o:<동아리>, 예전 평가 e:<묶음>.
alter table public.qe_blocks add column if not exists scope text not null default '';
alter table public.qe_blocks drop constraint if exists qe_blocks_blocker_id_blocked_id_key;
create unique index if not exists qe_blocks_scope_key on public.qe_blocks(blocker_id, blocked_id, scope);

create or replace function public.qe_block_scope(p public.qe_posts) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when p.kind = 'experience' then 'e:' || p.series_id::text
    when p.author_role = 'writer' then 'w:' || p.question_notice_id
    when p.author_role = 'operator' then 'o:' || p.author_club_id::text
    else 'n:' || p.question_notice_id
  end;
$$;

-- 목록·답글·신고·차단·알림이 모두 이 함수를 거친다. 차단은 양쪽 방향에 같은 범위를 쓴다.
create or replace function public.qe_visible(p public.qe_posts, p_viewer uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select p.deleted_at is null
    and (p.question_notice_id is null or public.qe_notice_open(p.question_notice_id))
    and (p.user_id = p_viewer
      or (p.hidden_at is null and not exists (
        select 1 from public.qe_blocks b
        where ((b.blocker_id = p.user_id and b.blocked_id = p_viewer)
            or (b.blocker_id = p_viewer and b.blocked_id = p.user_id))
          -- 범위 없이 남은 예전 차단은 익명 댓글에만 적용한다.
          and (b.scope = public.qe_block_scope(p) or (b.scope = '' and p.author_role is null)))));
$$;

-- 답글을 다룰 수 있는 자리인지: 부모가 보이거나, 지워지거나 숨겨져 빈 자리로 보인다. 차단 때문에 안 보이면 안 된다.
create or replace function public.qe_parent_shown(p_parent uuid, p_viewer uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.qe_posts p where p.id = p_parent
    and (public.qe_visible(p, p_viewer) or p.deleted_at is not null or p.hidden_at is not null));
$$;

create or replace function public.qe_report(p_post_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.qe_uid(); post public.qe_posts;
begin
  -- Serialize duplicates by reporter first, and the threshold by post second.
  perform pg_advisory_xact_lock(hashtextextended('qe_user:' || u::text, 0));
  if exists (select 1 from public.qe_reports where post_id = p_post_id and reporter_id = u) then return; end if;
  perform public.qe_rate(u, 'report', 20);
  select * into post from public.qe_posts where id = p_post_id for no key update;
  if not found or post.user_id = u or not public.qe_visible(post, u)
    or (post.parent_id is not null and not public.qe_parent_shown(post.parent_id, u)) then
    raise exception 'qe_not_available' using errcode = 'P0001';
  end if;
  insert into public.qe_reports(post_id, reporter_id) values (p_post_id, u);
  if (select count(*) from public.qe_reports where post_id = p_post_id) >= 3 then
    update public.qe_posts set hidden_at = now() where id = p_post_id;
  end if;
end $$;

create or replace function public.qe_block_author(p_post_id uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare u uuid := public.qe_uid(); post public.qe_posts; block_scope text; block_id uuid;
begin
  perform public.qe_rate(u, 'block', 20);
  select * into post from public.qe_posts where id = p_post_id;
  if not found or post.user_id = u or not public.qe_visible(post, u)
    or (post.parent_id is not null and not public.qe_parent_shown(post.parent_id, u)) then
    raise exception 'qe_not_available' using errcode = 'P0001';
  end if;
  block_scope := public.qe_block_scope(post);
  insert into public.qe_blocks(blocker_id, blocked_id, scope) values (u, post.user_id, block_scope)
  on conflict (blocker_id, blocked_id, scope) do nothing;
  select b.id into block_id from public.qe_blocks b
    where b.blocker_id = u and b.blocked_id = post.user_id and b.scope = block_scope;
  return block_id;
end $$;

-- 인자 하나가 늘었다. 옛 서명을 지워 PostgREST가 고를 함수가 하나가 되게 한다(3개 이름만 보내는 옛 웹은 기본값을 쓴다).
drop function if exists public.qe_create_question(text, text, uuid);
create or replace function public.qe_create_question(p_notice_id text, p_body text, p_parent_id uuid default null,
  p_expected_role text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  u uuid := public.qe_uid();
  cleaned text := public.qe_checked_body(p_body, true);
  new_id uuid;
  stamped text;
  stamped_club bigint;
begin
  perform public.qe_rate(u, 'create', 20);
  -- Serializes per-notice counts and alias allocation, and holds off notice deletion.
  perform 1 from public.platform_notices where id = p_notice_id for no key update;
  if not found or not public.qe_notice_open(p_notice_id) then
    raise exception 'qe_notice_not_found' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.qe_posts where question_notice_id = p_notice_id and user_id = u
    and hidden_at > now() - interval '30 days') then
    raise exception 'qe_hidden_recently' using errcode = 'P0001';
  end if;
  if p_parent_id is not null then
    perform 1 from public.qe_posts p where p.id = p_parent_id and p.question_notice_id = p_notice_id
      and p.parent_id is null and p.hidden_at is null and public.qe_visible(p, u) for no key update;
    if not found then raise exception 'qe_parent_unavailable' using errcode = 'P0001'; end if;
  end if;
  if (select count(*) from public.qe_posts where question_notice_id = p_notice_id and deleted_at is null) >= 200 then
    raise exception 'qe_limit_reached' using errcode = 'P0001';
  end if;
  select m.club_id into stamped_club from public.notice_club_meta m join public.club_operators o on o.club_id = m.club_id
    where m.notice_id = p_notice_id and o.user_id = u for share of m, o;
  stamped := case when stamped_club is not null then 'operator' else public.qe_author_role(u, p_notice_id) end;
  if coalesce(p_expected_role, 'anon') <> coalesce(stamped, 'anon') then
    raise exception 'qe_role_changed' using errcode = 'P0001';
  end if;
  -- 익명 번호는 익명으로 쓸 때만 받는다. 표시 있는 댓글이 번호를 갖고 있으면 빈자리가 채워질 때 사람이 드러난다.
  if stamped is null then
    insert into public.qe_question_aliases(notice_id, user_id, anon_no)
    select p_notice_id, u, coalesce(max(anon_no), 0) + 1
    from public.qe_question_aliases where notice_id = p_notice_id
    on conflict (notice_id, user_id) do nothing;
  end if;
  insert into public.qe_posts(kind, user_id, question_notice_id, parent_id, body, author_role, author_club_id)
  values ('question', u, p_notice_id, p_parent_id, cleaned, stamped, stamped_club)
  returning id into new_id;
  return new_id;
end $$;

-- 상세를 열 때 한 번 부른다. 작성자 식별자는 내보내지 않는다. 글쓴이·운영진 댓글에는 익명 번호도 없다.
create or replace function public.qe_list_comments(p_notice_id text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare u uuid := public.qe_uid(); items jsonb;
begin
  if not public.qe_notice_open(p_notice_id) then
    return jsonb_build_object('open', false);
  end if;
  with visible as materialized (
    select p.* from public.qe_posts p where p.question_notice_id = p_notice_id and public.qe_visible(p, u)
  ), gone as materialized (
    -- 남의 답글이 보이는데 지워졌거나 숨겨진 댓글. 본문·이름·번호는 내보내지 않는다.
    select p.id, p.created_at, case when p.deleted_at is not null then 'deleted' else 'hidden' end as removed
    from public.qe_posts p
    where p.question_notice_id = p_notice_id and p.parent_id is null and (p.deleted_at is not null or p.hidden_at is not null)
      and not exists (select 1 from visible v where v.id = p.id)
      and exists (select 1 from visible c where c.parent_id = p.id)
  ), shown as (
    select p.created_at, p.id, jsonb_build_object(
        'id', p.id, 'parent_id', coalesce(par.id, g.id), 'body', p.body,
        'anon_no', case when p.author_role is null then a.anon_no end,
        'role', case
          when p.author_role = 'operator' and not exists (select 1 from public.notice_club_meta m
            where m.notice_id = p.question_notice_id and m.club_id = p.author_club_id) then 'former_operator'
          when p.author_role = 'writer' and not exists (select 1 from public.club_submissions s
            where s.notice_id = p.question_notice_id and s.submitted_by = p.user_id) then 'former_writer'
          else p.author_role end,
        'created_at', p.created_at, 'mine', p.user_id = u, 'hidden', p.hidden_at is not null,
        'detached', p.parent_id is not null and par.id is null and g.id is null) as item
    from visible p
    left join public.qe_question_aliases a on a.notice_id = p.question_notice_id and a.user_id = p.user_id
    left join visible par on par.id = p.parent_id
    left join gone g on g.id = p.parent_id
    where p.parent_id is null or par.id is not null or g.id is not null or p.user_id = u
    union all
    select g.created_at, g.id, jsonb_build_object('id', g.id, 'parent_id', null, 'body', '', 'anon_no', null, 'role', null,
      'created_at', g.created_at, 'mine', false, 'hidden', false, 'detached', false, 'removed', g.removed)
    from gone g
  )
  select coalesce(jsonb_agg(s.item order by s.created_at, s.id), '[]'::jsonb) into items from shown s;
  return jsonb_build_object('open', true,
    'viewer_role', public.qe_author_role(u, p_notice_id),
    'has_operator', exists (select 1 from public.notice_club_meta m
      join public.club_operators o on o.club_id = m.club_id where m.notice_id = p_notice_id),
    'comments', items);
end $$;

-- 예전 웹용 목록: 표시 있는 댓글은 번호와 함께 내보내지 않는다(같은 사람의 익명 번호와 이어진다).
create or replace function public.qe_list_questions(p_notice_id text)
returns table (id uuid, parent_id uuid, body text, anon_no int, created_at timestamptz, mine boolean, hidden boolean, detached boolean)
language plpgsql stable security definer set search_path = '' as $$
declare u uuid := public.qe_uid();
begin
  return query
  with visible as materialized (
    select p.* from public.qe_posts p
    where p.question_notice_id = p_notice_id and p.author_role is null and public.qe_visible(p, u)
  )
  select p.id, par.id, p.body, a.anon_no, p.created_at, p.user_id = u, p.hidden_at is not null,
    p.parent_id is not null and par.id is null
  from visible p
  join public.qe_question_aliases a on a.notice_id = p.question_notice_id and a.user_id = p.user_id
  left join visible par on par.id = p.parent_id
  where p.parent_id is null or par.id is not null or p.user_id = u
  order by p.created_at, p.id;
end $$;

create or replace function public.qe_edit(p_post_id uuid, p_body text, p_satisfaction int default null, p_learning int default null,
  p_difficulty int default null, p_participated boolean default false)
returns void language plpgsql security definer set search_path = '' as $$
declare u uuid := public.qe_uid(); post_kind text; post_role text; post_notice text; post_club bigint; cleaned text;
begin
  perform public.qe_rate(u, 'edit', 60);
  select kind, author_role, question_notice_id, author_club_id into post_kind, post_role, post_notice, post_club from public.qe_posts
    where id = p_post_id and user_id = u and deleted_at is null and hidden_at is null
      and (question_notice_id is null or public.qe_notice_open(question_notice_id)) for no key update;
  if not found then raise exception 'qe_not_found' using errcode = 'P0001'; end if;
  -- 표시 있는 글은 쓴 때의 자격이 지금도 있을 때만 고친다(운영진: 그 동아리 글이고 그 동아리 운영진). 자격 행을 잠가
  -- 해제·동아리 변경·글 넘기기와 겹치지 않게 한다. 지우기는 언제나 된다.
  if post_role = 'operator' then
    perform 1 from public.club_operators o join public.notice_club_meta m on m.club_id = o.club_id
      where m.notice_id = post_notice and m.club_id = post_club and o.user_id = u for share of m, o;
    if not found then raise exception 'qe_role_ended' using errcode = 'P0001'; end if;
  elsif post_role = 'writer' then
    perform 1 from public.club_submissions s where s.notice_id = post_notice and s.submitted_by = u for share;
    if not found then raise exception 'qe_role_ended' using errcode = 'P0001'; end if;
  end if;
  cleaned := public.qe_checked_body(p_body, post_kind = 'question');
  if post_kind = 'experience' then
    perform public.qe_check_ratings(p_satisfaction, p_learning, p_difficulty);
  elsif p_satisfaction is not null or p_learning is not null or p_difficulty is not null or p_participated is true then
    raise exception 'qe_invalid_input' using errcode = '22023';
  end if;
  update public.qe_posts set body = cleaned, satisfaction = p_satisfaction, learning = p_learning,
    difficulty = p_difficulty, participated = coalesce(p_participated, false) where id = p_post_id;
end $$;

-- 이 migration을 처음 적용한 시각. 그 전 댓글·질문은 글쓴이·운영진에게 알리지 않는다(다시 적용해도 바뀌지 않는다).
do $$
begin
  if to_regprocedure('public.qe_club_push_since()') is null then
    execute format('create function public.qe_club_push_since() returns timestamptz language sql immutable security definer set search_path = '''' as %L',
      format('select %L::timestamptz', clock_timestamp()));
  end if;
end $$;

-- 알림 대상: ① 내 댓글에 달린 답글(기존) ② 동아리 모집 글의 새 댓글 → 글쓴이·운영진(①과 겹치면 ①만).
-- ②의 question_id는 그 기기·그 글에서 가장 오래된 대기 댓글이라 한 글의 새 댓글은 알림 하나로 묶인다.
-- 푸시 워커는 자주 도니 최근 24시간 댓글을 표 전체가 아니라 색인으로 찾는다.
create index if not exists qe_posts_recent_idx on public.qe_posts(created_at) where kind = 'question';

create or replace function public.question_reply_push_ready(p_now timestamptz default statement_timestamp())
returns table (
  user_id uuid, subscription_id uuid, question_id uuid, answer_id uuid,
  notice_id text, title text, endpoint text, p256dh text, auth_secret text
) language sql stable security definer set search_path = '' as $$
  with event as (
    select q.user_id as recipient, a.id as answer_id, q.id as question_id, q.question_notice_id as notice_id
    from public.qe_posts a
    join public.qe_posts q on q.id = a.parent_id and q.question_notice_id = a.question_notice_id
    where q.kind = 'question' and q.parent_id is null and q.deleted_at is null and q.hidden_at is null
      and a.kind = 'question' and a.user_id <> q.user_id
      and a.created_at >= p_now - interval '24 hours' and a.created_at <= p_now
      and a.hidden_at is null and public.qe_visible(a, q.user_id)
    union all
    select w.user_id, c.id, null::uuid, c.question_notice_id
    from public.qe_posts c
    cross join lateral public.qe_notice_owners(c.question_notice_id) w
    left join public.qe_posts parent on parent.id = c.parent_id
    where c.kind = 'question' and c.user_id <> w.user_id
      and c.created_at >= p_now - interval '24 hours' and c.created_at <= p_now
      and c.hidden_at is null and public.qe_visible(c, w.user_id)
      and c.created_at >= public.qe_club_push_since()
      and (c.parent_id is null or (parent.user_id <> w.user_id
        and parent.hidden_at is null and public.qe_visible(parent, w.user_id)))
  )
  select e.recipient, d.id,
    coalesce(e.question_id, first_value(e.answer_id) over (
      partition by d.id, e.notice_id, e.question_id is null order by a.created_at, a.id)),
    e.answer_id, n.id, n.title, d.endpoint, d.p256dh, d.auth_secret
  from event e
  join public.qe_posts a on a.id = e.answer_id
  join public.platform_notices n on n.id = e.notice_id
  -- Turning device notifications off deletes the subscription row, as with existing pushes.
  join public.user_push_subscriptions d on d.user_id = e.recipient
  left join public.user_preferences pref on pref.user_id = e.recipient
  left join public.question_reply_push_history h on h.subscription_id = d.id and h.answer_id = e.answer_id
  -- 이 기기를 등록하기 전에 달린 글은 새 알림이 아니다(기기를 새로 등록한 직후 과거 댓글 폭주 방지).
  where a.created_at >= d.created_at
    and coalesce(pref.notify_question_replies, true)
    -- Quiet hours do not consume the comment; it is eligible after quiet hours, within the 24h window.
    and not public.push_quiet_now(pref.quiet_start, pref.quiet_end, p_now)
    and (h.answer_id is null or (h.status in ('pending', 'failed') and h.attempt_count < 3
      and h.updated_at < statement_timestamp() - interval '30 minutes'))
    -- 새 댓글 알림(②)은 기기·글마다 1시간에 1번, 하루 5번. 그 사이 댓글은 다음 알림 하나에 합쳐진다. 재시도는 막지 않는다.
    and (e.question_id is not null or h.answer_id is not null or (
      select count(distinct h2.claim_token) filter (where h2.updated_at > p_now - interval '24 hours') < 5
        and count(*) filter (where h2.updated_at > p_now - interval '1 hour') = 0
      from public.question_reply_push_history h2
      join public.qe_posts p2 on p2.id = h2.answer_id
      left join public.qe_posts par2 on par2.id = p2.parent_id
      where h2.subscription_id = d.id and h2.updated_at > p_now - interval '24 hours'
        and p2.question_notice_id = e.notice_id
        and par2.user_id is distinct from e.recipient and h2.status in ('pending', 'sent')));
$$;

create or replace function public.list_question_reply_push_candidates(
  p_limit integer default 20, p_now timestamptz default statement_timestamp()
) returns table (user_id uuid, subscription_id uuid, question_id uuid, answer_count integer)
language sql stable security definer set search_path = '' as $$
  select r.user_id, r.subscription_id, r.question_id, count(*)::integer
  from public.question_reply_push_ready(p_now) r
  join public.qe_posts a on a.id = r.answer_id
  group by r.user_id, r.subscription_id, r.question_id
  order by min(a.created_at), r.question_id, r.subscription_id
  limit least(greatest(coalesce(p_limit, 20), 1), 100);
$$;

-- 반환에 kind만 더한다(예전 워커는 무시한다).
create or replace function public.claim_question_reply_push(
  p_user_id uuid, p_subscription_id uuid, p_question_id uuid,
  p_now timestamptz default statement_timestamp()
) returns jsonb language sql volatile security definer set search_path = '' as $$
  with candidate as materialized (
    select r.* from public.question_reply_push_ready(p_now) r
    where r.user_id = p_user_id and r.subscription_id = p_subscription_id and r.question_id = p_question_id
  ), token as materialized (
    select gen_random_uuid() as id
  ), claimed as (
    insert into public.question_reply_push_history as h
      (user_id, subscription_id, answer_id, claim_token, updated_at)
    select c.user_id, c.subscription_id, c.answer_id, t.id, statement_timestamp()
    from candidate c cross join token t
    order by c.answer_id
    on conflict (subscription_id, answer_id) do update
      set status = 'pending', attempt_count = h.attempt_count + 1,
          claim_token = excluded.claim_token, updated_at = statement_timestamp()
      where h.user_id = excluded.user_id and h.status in ('pending', 'failed') and h.attempt_count < 3
        and h.updated_at < statement_timestamp() - interval '30 minutes'
    returning h.answer_id, h.claim_token
  )
  select jsonb_build_object(
    'claim_token', claimed.claim_token, 'user_id', c.user_id, 'subscription_id', c.subscription_id,
    'question_id', c.question_id, 'notice_id', c.notice_id, 'title', c.title,
    'endpoint', c.endpoint, 'p256dh', c.p256dh, 'auth_secret', c.auth_secret,
    'answer_count', count(*)::integer,
    'kind', case when exists (select 1 from public.qe_posts p where p.id = c.question_id and p.user_id = c.user_id)
      then 'reply' else 'club_comment' end
  )
  from candidate c join claimed on claimed.answer_id = c.answer_id
  group by claimed.claim_token, c.user_id, c.subscription_id, c.question_id, c.notice_id, c.title,
           c.endpoint, c.p256dh, c.auth_secret;
$$;

-- 차단 줄을 구별할 수 있게 어디에서 막았는지(공지 제목·동아리 이름)를 함께 준다. 작성자는 드러나지 않는다.
drop function if exists public.qe_list_blocks();
create function public.qe_list_blocks() returns table (id uuid, created_at timestamptz, label text)
language plpgsql stable security definer set search_path = '' as $$
declare u uuid := public.qe_uid();
begin
  return query select b.id, b.created_at, case left(b.scope, 2)
      when 'o:' then (select c.name from public.clubs c where c.id::text = substr(b.scope, 3))
      else (select n.title from public.platform_notices n where n.id = substr(b.scope, 3) and n.source_id <> 'club-flagged')
    end
    from public.qe_blocks b where b.blocker_id = u order by b.created_at desc, b.id;
end $$;

-- 새 후기는 더 받지 않는다(예전 글의 고치기·지우기는 그대로).
revoke execute on function public.qe_create_experience(text, int, int, int, text, boolean) from authenticated;

revoke all on function public.qe_create_question(text, text, uuid, text), public.qe_list_blocks(),
  public.qe_parent_shown(uuid, uuid), public.qe_scrub_orphan(), public.qe_club_push_since()
  from public, anon, authenticated, service_role;
grant execute on function public.qe_create_question(text, text, uuid, text), public.qe_list_blocks() to authenticated;

revoke all on function public.qe_notice_open(text), public.qe_notice_owners(text), public.qe_author_role(uuid, text),
  public.qe_block_scope(public.qe_posts), public.qe_list_comments(text) from public, anon, authenticated, service_role;
grant execute on function public.qe_list_comments(text) to authenticated;

commit;
