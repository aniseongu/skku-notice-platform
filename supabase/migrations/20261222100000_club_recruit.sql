begin;
set local lock_timeout = '3s';

-- 동아리·학회·소모임 모집 공고(1단계 자동 수집 기반, 2026-12-22).
-- 모집 글은 현장실습(coop)처럼 기존 공지 표(platform_notices)에 출처를 따로 두고 담는다. 그래서 읽음·저장·마감 알림·캘린더가 그대로 된다.
--   club-campus     교내 동아리·학회(중앙·단과대·학회·미분류)   club-federation  외부 연합 동아리(낮은 우선순위)
--   club-flagged    종교·정치 의심 글(어떤 사용자에게도 보이지 않는다)
-- 학교 공지가 동아리 모집이면 공지를 복사하지 않고 notice_club_meta만 덧붙인다(origin school_notice).
-- 링커리어 등 바깥 글은 제목·추출한 항목만 담고 원문 본문·그림·작성자·연락처는 저장하지 않는다.
-- 회장 이름·연락처는 어디에도 저장하지 않는다.

alter table public.platform_sources add column if not exists club boolean not null default false;

create or replace function public.club_touch_updated_at() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if (to_jsonb(new) - 'updated_at') is distinct from (to_jsonb(old) - 'updated_at')
  then new.updated_at := clock_timestamp();
  else new.updated_at := old.updated_at;
  end if;
  return new;
end $$;
revoke all on function public.club_touch_updated_at() from public, anon, authenticated;

-- 동아리 목록(학교 공개 페이지에서 모은 이름·소개·SNS 링크·모집 시기 문장)
create table if not exists public.clubs (
  id bigint generated always as identity primary key,
  name text not null check (char_length(name) between 1 and 80),
  kind text not null check (kind in ('central', 'college', 'academic', 'federation')),
  campus text check (campus in ('인사', '자과')),
  org text check (org is null or char_length(org) between 1 and 60),
  summary text not null default '' check (char_length(summary) <= 200),
  links jsonb not null default '[]'::jsonb
    check (jsonb_typeof(links) = 'array' and jsonb_array_length(links) <= 10
           and not jsonb_path_exists(links, '$[*] ? (!(@.url like_regex "^https://"))')),
  recruit_hint text not null default '' check (char_length(recruit_hint) <= 160),
  source_url text not null check (source_url like 'https://%'),
  flagged text check (flagged in ('religion', 'politics')),
  updated_at timestamptz not null default now(),
  removed_at timestamptz
);
create unique index if not exists clubs_name_org_key on public.clubs (name, (coalesce(org, '')));
create index if not exists clubs_updated_at_idx on public.clubs (updated_at);
drop trigger if exists clubs_touch_updated_at on public.clubs;
create trigger clubs_touch_updated_at before update on public.clubs
  for each row execute function public.club_touch_updated_at();

-- 모집 글(platform_notices 행)에 붙는 동아리 정보. 마감의 기준은 platform_notices.deadline이고 ends_at은 같은 값을 옮겨 둔 것이다.
create table if not exists public.notice_club_meta (
  notice_id text primary key references public.platform_notices(id) on delete cascade,
  club_id bigint references public.clubs(id) on delete set null,
  category text not null default 'unknown' check (category in ('central', 'college', 'academic', 'federation', 'unknown')),
  flagged text check (flagged in ('religion', 'politics')),
  apply_url text check (apply_url is null or apply_url like 'https://%'),
  starts_on date,
  ends_at timestamptz,
  always_open boolean not null default false,
  origin text not null check (origin in ('school_notice', 'linkareer', 'everytime', 'share', 'operator')),
  origin_post_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists notice_club_meta_origin_key
  on public.notice_club_meta (origin, origin_post_id) where origin_post_id is not null;
create index if not exists notice_club_meta_club_idx on public.notice_club_meta (club_id);
drop trigger if exists notice_club_meta_touch_updated_at on public.notice_club_meta;
create trigger notice_club_meta_touch_updated_at before update on public.notice_club_meta
  for each row execute function public.club_touch_updated_at();

-- 워커가 마지막으로 모은 시각(주 1회 동아리 목록, 시간당 링커리어). 앱 사용자는 읽지 못한다.
create table if not exists public.club_collection_state (
  key text primary key,
  last_success_at timestamptz not null
);

alter table public.clubs enable row level security;
alter table public.notice_club_meta enable row level security;
alter table public.club_collection_state enable row level security;
revoke all on public.clubs, public.notice_club_meta, public.club_collection_state from public, anon, authenticated;
grant select on public.clubs, public.notice_club_meta to authenticated;
grant all on public.clubs, public.notice_club_meta, public.club_collection_state to service_role;
grant usage, select on sequence public.clubs_id_seq to service_role;
drop policy if exists clubs_read on public.clubs;
create policy clubs_read on public.clubs for select to authenticated using (removed_at is null and flagged is null);
drop policy if exists notice_club_meta_read on public.notice_club_meta;
create policy notice_club_meta_read on public.notice_club_meta for select to authenticated using (flagged is null);

-- 출처 세 개. 구독은 club-campus만 기본으로 둔다(알림 꺼짐). club-flagged는 아무도 읽거나 구독하지 못한다.
insert into public.platform_sources (id, name, url, club)
values ('club-campus', '동아리·학회', 'https://skku-notice-platform.pages.dev/?club=campus', true),
       ('club-federation', '외부 연합 동아리', 'https://skku-notice-platform.pages.dev/?club=federation', true),
       ('club-flagged', '동아리(숨김)', 'https://skku-notice-platform.pages.dev/?club=flagged', true)
on conflict (id) do update set name = excluded.name, club = true;

drop policy if exists "Signed-in can read sources" on public.platform_sources;
create policy "Signed-in can read sources" on public.platform_sources for select to authenticated
  using (id <> 'club-flagged');
drop policy if exists "Signed-in can read notices" on public.platform_notices;
create policy "Signed-in can read notices" on public.platform_notices for select to authenticated
  using (source_id <> 'club-flagged');

-- club-flagged는 구독할 수 없다(웹 목록에도 안 나온다). 서버 쪽은 service_role만 넣을 수 있다.
drop policy if exists "Users can insert their subscriptions" on public.user_source_subscriptions;
create policy "Users can insert their subscriptions" on public.user_source_subscriptions
  for insert to authenticated with check ((select auth.uid()) = user_id and source_id <> 'club-flagged');
drop policy if exists "Users can update their subscriptions" on public.user_source_subscriptions;
create policy "Users can update their subscriptions" on public.user_source_subscriptions
  for update to authenticated using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id and source_id <> 'club-flagged');

-- 기존 모든 사용자를 club-campus에 알림 없이 구독시킨다(이미 있으면 그대로 둔다).
insert into public.user_source_subscriptions (user_id, source_id, notifications_enabled)
select u.id, 'club-campus', false from auth.users u
on conflict (user_id, source_id) do nothing;

-- "작년 이맘때 모집했어요": 동아리별 최근 2년 모집 시작 달. 호출자 권한이라 RLS가 그대로 적용된다.
create or replace view public.club_recruit_months with (security_invoker = true) as
select club_id,
       extract(month from starts_on)::int as month,
       count(*)::int as times,
       max(starts_on) as last_started_on
from public.notice_club_meta
where club_id is not null and starts_on >= (current_date - interval '2 years')
group by club_id, extract(month from starts_on);
revoke all on public.club_recruit_months from public, anon, authenticated;
grant select on public.club_recruit_months to authenticated, service_role;

-- 동아리 목록 한 쪽을 한 번에 맞춘다: 새 동아리 추가, 바뀐 것만 갱신(updated_at), 쪽에서 사라진 것은 removed_at.
-- 행마다 호출하지 않으려고 jsonb 배열 하나로 받는다. 빈 배열이면 아무것도 지우지 않는다(파싱 실패 보호).
create or replace function public.club_sync_directory(p_source_url text, p_rows jsonb)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare changed integer;
begin
  if p_source_url is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    return 0;
  end if;
  insert into public.clubs as c (name, kind, campus, org, summary, links, recruit_hint, source_url, flagged, removed_at)
  select r.name, r.kind, r.campus, r.org, coalesce(r.summary, ''), coalesce(r.links, '[]'::jsonb),
         coalesce(r.recruit_hint, ''), r.source_url, r.flagged, null
  from jsonb_to_recordset(p_rows) as r(name text, kind text, campus text, org text, summary text,
                                       links jsonb, recruit_hint text, source_url text, flagged text)
  on conflict (name, (coalesce(org, ''))) do update
    set kind = excluded.kind, campus = excluded.campus, summary = excluded.summary, links = excluded.links,
        recruit_hint = excluded.recruit_hint, source_url = excluded.source_url, flagged = excluded.flagged,
        removed_at = null;
  get diagnostics changed = row_count;
  update public.clubs set removed_at = now()
  where source_url = p_source_url and removed_at is null
    and not exists (select 1 from jsonb_to_recordset(p_rows) as r(name text, org text)
                    where r.name = clubs.name and coalesce(r.org, '') = coalesce(clubs.org, ''));
  return changed;
end $$;
revoke all on function public.club_sync_directory(text, jsonb) from public, anon, authenticated;
grant execute on function public.club_sync_directory(text, jsonb) to service_role;

-- 모집 글을 한 번에 저장한다(워커가 묶음 하나로 부른다).
--  * 학교 공지(origin school_notice): 공지는 이미 있다. 정보(notice_club_meta)만 덧붙이고, deadline은 비어 있을 때만 채운다.
--  * 그 밖(linkareer 등): category로 출처를 고르고(flagged면 club-flagged, 연합이면 club-federation, 아니면 club-campus)
--    platform_notices 행을 만든다. 본문은 워커가 만든 짧은 한 줄만 받는다. deadline·category 이름이 기존 마감 알림·캘린더에 그대로 쓰인다.
-- 같은 바깥 글(origin, origin_post_id)이 다른 출처로 옮겨 가면 예전 행을 지우고 새로 만든다.
create or replace function public.club_upsert_posts(p_rows jsonb)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r record;
  nid text;
  sid text;
  label text;
  saved integer := 0;
begin
  if jsonb_typeof(p_rows) <> 'array' then
    return 0;
  end if;
  for r in select * from jsonb_to_recordset(p_rows) as x(
      origin text, origin_post_id text, notice_id text, article_no text, title text, url text, posted_on date,
      deadline timestamptz, body text, club_id bigint, category text, flagged text, apply_url text,
      starts_on date, always_open boolean)
  loop
    if r.origin = 'school_notice' then
      nid := r.notice_id;
      if nid is null or not exists (select 1 from public.platform_notices where id = nid) then
        continue;
      end if;
      update public.platform_notices set deadline = r.deadline where id = nid and deadline is null and r.deadline is not null;
    else
      if r.article_no is null or r.article_no !~ '^[0-9]+$' or r.title is null or r.url is null then
        continue;
      end if;
      sid := case when r.flagged is not null then 'club-flagged'
                  when r.category = 'federation' then 'club-federation'
                  else 'club-campus' end;
      label := case r.category when 'central' then '중앙동아리' when 'college' then '단과대 동아리'
                               when 'academic' then '학회' when 'federation' then '연합 동아리' else '동아리' end;
      nid := sid || '/' || r.article_no;
      delete from public.platform_notices n using public.notice_club_meta m
       where m.notice_id = n.id and m.origin = r.origin and m.origin_post_id = r.origin_post_id and n.id <> nid;
      insert into public.platform_notices as n
        (id, source_id, article_no, title, category, url, posted_on, deadline, first_seen, fetched_at, body)
      values (nid, sid, r.article_no, left(r.title, 300), label, r.url, coalesce(r.posted_on, current_date),
              r.deadline, now(), now(), left(coalesce(r.body, ''), 300))
      on conflict (id) do update
        set title = excluded.title, category = excluded.category, url = excluded.url,
            deadline = excluded.deadline, body = excluded.body;
    end if;
    insert into public.notice_club_meta as m
      (notice_id, club_id, category, flagged, apply_url, starts_on, ends_at, always_open, origin, origin_post_id)
    values (nid, r.club_id, coalesce(r.category, 'unknown'), r.flagged, r.apply_url, r.starts_on, r.deadline,
            coalesce(r.always_open, false), r.origin, r.origin_post_id)
    on conflict (notice_id) do update
      set club_id = excluded.club_id, category = excluded.category, flagged = excluded.flagged,
          apply_url = excluded.apply_url, starts_on = excluded.starts_on, ends_at = excluded.ends_at,
          always_open = excluded.always_open, origin_post_id = excluded.origin_post_id;
    saved := saved + 1;
  end loop;
  return saved;
end $$;
revoke all on function public.club_upsert_posts(jsonb) from public, anon, authenticated;
grant execute on function public.club_upsert_posts(jsonb) to service_role;

-- ── 동아리 출처는 공개 경로(공유 미리보기, 사이트맵, RSS, IndexNow, OG)와 AI 대기열에서 뺀다 ──
-- 아래 함수는 이전 정의와 같고, 동아리 출처를 건너뛰는 조건 한 줄씩만 더했다. 권한은 그대로 유지된다.

create or replace function public.get_public_notice(p_id text)
returns table (
  id text,
  source_id text,
  source_name text,
  external boolean,
  title text,
  category text,
  url text,
  posted_on date,
  deadline timestamptz,
  body text,
  body_html text,
  attachments jsonb,
  coop boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_id is null or length(p_id) > 200 or p_id !~ '^[a-z0-9-]+/[0-9]+$' then
    raise exception 'invalid notice id' using errcode = '22023';
  end if;
  return query
    select n.id, n.source_id, s.name, s.external, n.title, n.category, n.url,
           n.posted_on, n.deadline, n.body, n.body_html,
           coalesce((
             select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
               'name', file.value ->> 'name', 'url', file.value ->> 'url',
               'type', file.value ->> 'type', 'size', file.value ->> 'size'
             )) order by file.position)
               from jsonb_array_elements(n.attachments) with ordinality as file(value, position)
              where jsonb_typeof(file.value -> 'name') = 'string'
                and jsonb_typeof(file.value -> 'url') = 'string'
                and file.value ->> 'url' ~* '^https?://'
           ), '[]'::jsonb), s.coop
      from public.platform_notices n
      join public.platform_sources s on s.id = n.source_id
     where n.id = p_id
       and not s.club
       and (n.expires_at is null or n.expires_at >= now());
end;
$$;

create or replace function public.get_public_sitemap(p_page integer default 0)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  if p_page is null or p_page < 0 or p_page >= 50000 then
    raise exception 'invalid sitemap page' using errcode = '22023';
  end if;
  with eligible as materialized (
    select n.id, coalesce(n.changed_at::text, n.posted_on::text) as lastmod
      from public.platform_notices n
      join public.platform_sources s on s.id = n.source_id
     where not s.club and (n.expires_at is null or n.expires_at >= now())
  ), page as (
    select id, lastmod from eligible order by id limit 1000 offset (p_page::bigint * 1000)
  )
  select jsonb_build_object(
    'pages', greatest(1, ceil((select count(*) from eligible) / 1000.0)::integer),
    'notices', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'lastmod', lastmod) order by id) from page), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

create or replace function public.get_public_notice_feed()
returns table (id text, title text, source_name text, posted_on date, changed_at timestamptz)
language sql stable security definer set search_path = ''
as $$
  select n.id, n.title, s.name, n.posted_on, n.changed_at
    from public.platform_notices n join public.platform_sources s on s.id = n.source_id
   where not s.club and (n.expires_at is null or n.expires_at >= now())
   order by coalesce(n.changed_at, n.posted_on::timestamptz) desc, n.id
   limit 50;
$$;

CREATE OR REPLACE FUNCTION public.list_byok_pending_school(p_user_id uuid, p_limit integer DEFAULT 6)
 RETURNS TABLE(notice_id text, title text, body text)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
select n.id, n.title,
           left(concat_ws(E'\n', n.body, (
select string_agg(c.extracted_text, E'\n')
from (select image.content_sha256, image.engine_version from public.platform_notice_images image
where image.notice_id = n.id and image.status = 'ready' order by image.image_url limit 3) ready
join public.platform_ocr_cache c on c.content_sha256 = ready.content_sha256 and c.engine_version = ready.engine_version
                                                                      )), 6000)
from public.user_byok_keys k
join public.platform_notices n on true
join public.platform_sources s on s.id = n.source_id and not s.external and not s.club
left join public.user_notice_judgments j on j.user_id = k.user_id and j.notice_id = n.id
left join public.user_source_subscriptions us on us.user_id = k.user_id and us.source_id = n.source_id
where k.user_id = p_user_id and k.disabled_at is null
and not public.dup_loser(n.id, p_user_id)   -- 같은 글을 먼저 본 다른 글이 있으면 키를 쓰지 않는다
and (j.notice_id is null or (n.deadline is null and not j.deadline_checked))
and (n.deadline >= now() or (n.deadline is null and n.first_seen >= now() - interval '30 days'))
and (n.fetched_at is not null or n.first_seen < now() - interval '6 hours')
and (nullif(btrim(n.body), '') is not null or jsonb_array_length(n.images) = 0
or (select count(*) from public.platform_notice_images i where i.notice_id = n.id
                    and (i.status = 'ready' or i.last_attempt_at >= timestamptz '9999-01-01'))
                                                                                                                       >= least(jsonb_array_length(n.images), 3)
or n.first_seen < now() - interval '6 hours')
order by (us.user_id is null), not (n.deadline is not null and n.deadline < now() + interval '14 days'), case when (n.deadline is not null and n.deadline < now() + interval '14 days') then n.deadline end, n.first_seen desc, n.id
limit least(greatest(coalesce(p_limit, 6), 1), 6);
$function$
;

create or replace function public.list_byok_pending_translation(p_user_id uuid, p_limit integer default 3)
returns table (notice_id text, title text, body text, attempts integer)
language sql stable set search_path = '' as $$
  select n.id, n.title, n.body, coalesce(t.attempts, 0)
  from public.user_byok_keys k
  join public.platform_notices n on n.fetched_at is not null and n.is_english
    and not exists (select 1 from public.platform_sources cs where cs.id = n.source_id and cs.club)
  left join public.user_notice_translations t on t.user_id = k.user_id and t.notice_id = n.id
  where k.user_id = p_user_id and k.disabled_at is null
    and t.title is null and coalesce(t.attempts, 0) < 2
    -- 같은 공지를 먼저 감지한 사본이 있으면 번역하지 않는다(대표 글 하나만)
    and not public.dup_loser(n.id, p_user_id)
  order by n.first_seen desc, n.id
  limit least(greatest(coalesce(p_limit, 3), 1), 3);
$$;

create or replace function public.enqueue_graduation_assessments(p_limit integer, p_dormant_users uuid[])
returns integer
language plpgsql set search_path = '' as $$
declare
  added integer := 0;
  requeued integer := 0;
begin
  with cand_n as materialized (
    select n.id, n.source_id, n.first_seen, coalesce(s.external, false) as external
    from public.platform_notices n
    left join public.platform_sources s on s.id = n.source_id
    where n.first_seen > now() - interval '30 days'
      and not coalesce(s.club, false)
      and public.is_graduation_candidate_notice(n.title, n.source_id, coalesce(s.external, false))
      and (n.deadline is null or n.deadline >= now())
  ), wanted as (
    select p.user_id, n.id as notice_id
    from public.user_profiles p
    join cand_n n on true
    where p.onboarded_at is not null
      and p.user_id not in (select unnest(p_dormant_users))
      and (n.external
           or exists (select 1 from public.user_source_subscriptions sub where sub.user_id = p.user_id and sub.source_id = n.source_id))
      and (
        (p.programs->0->>'college' = '소프트웨어융합대학' and p.programs->0->>'department' = '소프트웨어학과'
          and p.dept_internship_done is not true)
        or (p.university_3p_internship_done is not true and p.university_3p_internship_selected is not false)
      )
      and not exists (select 1 from public.user_notice_graduation_assessments a
                      where a.user_id = p.user_id and a.notice_id = n.id)
      -- 같은 공지를 먼저 감지한 사본이 있으면 대기열에 넣지 않는다(대표 글 하나만)
      and not public.dup_loser(n.id, p.user_id)
    order by n.external, n.first_seen desc   -- 성균관대 공지 먼저, 그 안에서 새 글부터
    limit greatest(p_limit, 0)
  ), inserted as (
    insert into public.user_notice_graduation_assessments (user_id, notice_id, status)
    select user_id, notice_id, 'PENDING' from wanted
    on conflict do nothing
    returning 1
  )
  select count(*) into added from inserted;

  with changed as (
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    join public.user_profiles p on p.user_id = a.user_id
    where a.status = 'READY' and a.assessed_at < p.updated_at
    union
    -- 판정한 뒤에 그림 글자(OCR)가 새로 나왔으면 그 글자까지 보고 다시 판정한다
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    join public.platform_notice_images i on i.notice_id = a.notice_id and i.status = 'ready'
    join public.platform_ocr_cache c on c.content_sha256 = i.content_sha256 and c.engine_version = i.engine_version
    where a.status = 'READY' and c.processed_at > a.assessed_at
    union
    -- 판정한 뒤에 이 사용자의 LLM 판정이 새로 생겼으면(소프트웨어 직무가 아니라는 이유 등) 그 이유까지 보고 다시 판정한다
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    join public.user_notice_judgments j on j.user_id = a.user_id and j.notice_id = a.notice_id
    where a.status = 'READY' and j.created_at > a.assessed_at
    union
    -- AI 없이 끝난 결과는 최근 7일 안의 마감 전 대표 공지만 다시 확인한다(오래된 공지·사본에 한도를 쓰지 않는다).
    -- 키는 그 사용자 본인 것만: Gemini 키 행이 있으면 그 한도를, Groq만 있으면 워커가 한도를 본다.
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    join public.platform_notices sn on sn.id = a.notice_id
    left join public.user_byok_keys k on k.user_id = a.user_id and k.disabled_at is null
    where a.status = 'READY'
      and a.ai_status in ('no_key', 'unavailable', 'limit')
      and a.assessed_at < now() - interval '1 hour'
      and ((k.user_id is not null and (k.used_on is distinct from current_date or k.used_today < 30))
           or (k.user_id is null and public.active_ai_key_since(a.user_id) is not null))
      and sn.first_seen >= now() - interval '7 days'
      and (sn.deadline is null or sn.deadline >= now())
      and not public.dup_loser(a.notice_id, a.user_id)
  ), stale as (
    select a.user_id, a.notice_id
    from changed ch
    join public.user_notice_graduation_assessments a on a.user_id = ch.user_id and a.notice_id = ch.notice_id
    join public.user_profiles p on p.user_id = a.user_id
    join public.platform_notices sn on sn.id = a.notice_id
    left join public.platform_sources ss on ss.id = sn.source_id
    where a.status = 'READY'
      and a.user_id not in (select unnest(p_dormant_users))
      and (coalesce(ss.external, false)
           or exists (select 1 from public.user_source_subscriptions sub
                      where sub.source_id = sn.source_id and sub.user_id = a.user_id))
    -- 성균관대 공지 먼저, 그 안에서 새 글부터(옛 순서: 가장 오래 판정한 것부터)
    order by coalesce(ss.external, false), sn.first_seen desc, a.assessed_at, a.notice_id, a.user_id
    limit 3
  ), requeue as (
    update public.user_notice_graduation_assessments a
    set status = 'PENDING', requested_at = now()
    from stale s where a.user_id = s.user_id and a.notice_id = s.notice_id
    returning 1
  )
  select count(*) into requeued from requeue;

  return added + requeued;
end $$;

CREATE OR REPLACE FUNCTION public.notice_ai_waiting(p_user uuid, p_notice text)
 RETURNS boolean
 LANGUAGE sql
 STABLE COST 500
 SET search_path TO ''
AS $function$
  select coalesce((
    select
      not coalesce(s.club, false) and not (
        n.first_seen < now() - interval '24 hours'
        or (n.deadline is not null and n.deadline < now() + interval '24 hours')
        or public.dup_loser(n.id, p_user)
      )
      and (
        -- 학교 글 판정
        (
          not coalesce(s.external, false)
          and exists (select 1 from public.user_byok_keys k where k.user_id = p_user and k.disabled_at is null)
          and coalesce((select pref.ai_enabled from public.user_ai_preferences pref where pref.user_id = p_user), true)
          and (n.deadline >= now() or (n.deadline is null and n.first_seen >= now() - interval '30 days'))
          and not exists (select 1 from public.user_notice_judgments j where j.user_id = p_user and j.notice_id = n.id)
        )
        -- 외부 공고 판정(list_byok_pending): 키는 Gemini·Groq 어느 쪽이든
        or (
          coalesce(s.external, false)
          and n.first_seen >= now() - interval '14 days'
          and (n.deadline is null or n.deadline >= now())
          and public.active_ai_key_since(p_user) is not null
          and coalesce((select pref.ai_enabled from public.user_ai_preferences pref where pref.user_id = p_user), true)
          and not exists (select 1 from public.user_notice_judgments j where j.user_id = p_user and j.notice_id = n.id)
        )
        -- 졸업요건: AI 한도·장애로 AI 없이 끝난 결과는 다시 확인할 때까지 기다린다(판정 워커가 12시간 뒤 재시도).
        or (
          exists (select 1 from public.user_notice_graduation_assessments a
                  where a.user_id = p_user and a.notice_id = n.id and a.ai_status in ('limit', 'unavailable'))
          and public.active_ai_key_since(p_user) is not null
          and coalesce((select pref.ai_enabled from public.user_ai_preferences pref where pref.user_id = p_user), true)
        )
        -- 졸업요건: 진행 중인 요청
        or exists (select 1 from public.user_notice_graduation_assessments a
                   where a.user_id = p_user and a.notice_id = n.id and a.status = 'PENDING' and a.assessed_at is null)
        -- 졸업요건: 곧 요청이 만들어질 글
        or (
          not exists (select 1 from public.user_notice_graduation_assessments a
                      where a.user_id = p_user and a.notice_id = n.id)
          and exists (
            select 1 from public.user_profiles p
            where p.user_id = p_user and p.onboarded_at is not null
              and public.is_graduation_candidate_notice(n.title, n.source_id, coalesce(s.external, false))
              and (n.deadline is null or n.deadline >= now())
              and (coalesce(s.external, false)
                   or exists (select 1 from public.user_source_subscriptions sub
                              where sub.user_id = p.user_id and sub.source_id = n.source_id))
              and (
                (p.programs->0->>'college' = '소프트웨어융합대학' and p.programs->0->>'department' = '소프트웨어학과'
                  and p.dept_internship_done is not true)
                or (p.university_3p_internship_done is not true and p.university_3p_internship_selected is not false)
              )
          )
        )
        -- 번역: 영어 공지를 Gemini 키 사용자가 아직 번역하지 않았을 때
        or (
          n.fetched_at is not null
          and exists (select 1 from public.user_byok_keys k where k.user_id = p_user and k.disabled_at is null)
          and coalesce((select pref.ai_enabled from public.user_ai_preferences pref where pref.user_id = p_user), true)
          and not exists (select 1 from public.user_notice_translations t
                          where t.user_id = p_user and t.notice_id = n.id and (t.title is not null or t.attempts >= 2))
          and n.is_english
        )
      )
    from public.platform_notices n
    left join public.platform_sources s on s.id = n.source_id
    where n.id = p_notice
  ), false);
$function$;

create or replace function public.notice_ai_waiting_pairs(p_users uuid[], p_notices text[])
returns table (user_id uuid, notice_id text)
language sql stable set search_path = '' as $$
  select pair.user_id, pair.notice_id
  from unnest(p_users, p_notices) as pair(user_id, notice_id)
  join public.platform_notices n on n.id = pair.notice_id
  left join public.platform_sources s on s.id = n.source_id
  left join public.user_ai_preferences pref on pref.user_id = pair.user_id
  left join public.user_byok_keys k on k.user_id = pair.user_id and k.disabled_at is null
  left join public.user_notice_judgments j on j.user_id = pair.user_id and j.notice_id = n.id
  left join public.user_notice_graduation_assessments a on a.user_id = pair.user_id and a.notice_id = n.id
  left join public.user_profiles profile on profile.user_id = pair.user_id
  -- 이 공통 24시간 조건을 만족하면 각 판정의 기존 기간 제한과 마감 전 조건도 충족한다.
  where n.first_seen >= now() - interval '24 hours'
    and not coalesce(s.club, false)
    and (n.deadline is null or n.deadline >= now() + interval '24 hours')
    and not public.dup_loser(n.id, pair.user_id)
    and (
      -- 학교 글 판정
      (not coalesce(s.external, false) and k.user_id is not null and coalesce(pref.ai_enabled, true)
       and j.user_id is null)
      -- 외부 공고 판정
      or (coalesce(s.external, false) and coalesce(pref.ai_enabled, true) and j.user_id is null
          and public.active_ai_key_since(pair.user_id) is not null)
      -- 졸업요건 재시도, 진행 중인 요청, 곧 요청이 만들어질 글
      or (a.ai_status in ('limit', 'unavailable') and coalesce(pref.ai_enabled, true)
          and public.active_ai_key_since(pair.user_id) is not null)
      or (a.status = 'PENDING' and a.assessed_at is null)
      or (a.user_id is null and profile.onboarded_at is not null
          and public.is_graduation_candidate_notice(n.title, n.source_id, coalesce(s.external, false))
          and (coalesce(s.external, false)
               or exists (select 1 from public.user_source_subscriptions sub
                          where sub.user_id = pair.user_id and sub.source_id = n.source_id))
          and ((profile.programs->0->>'college' = '소프트웨어융합대학'
                and profile.programs->0->>'department' = '소프트웨어학과'
                and profile.dept_internship_done is not true)
               or (profile.university_3p_internship_done is not true
                   and profile.university_3p_internship_selected is not false)))
      -- 번역
      or (n.fetched_at is not null and k.user_id is not null and coalesce(pref.ai_enabled, true)
          and not exists (select 1 from public.user_notice_translations t
                          where t.user_id = pair.user_id and t.notice_id = n.id and (t.title is not null or t.attempts >= 2))
          and n.is_english)
    );
$$;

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
     join public.platform_sources s on s.id = n.source_id and not s.external and not s.club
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
        and not s.club   -- 동아리 출처는 학교 수집·링커리어 실행에서 파생돼 별도 늦음 경고를 두지 않는다
        and (s.last_success_at is null or s.last_success_at < now() - interval '3 hours')
    ), '[]'::jsonb)
  ) into result;
  return result;
end $$;

commit;
