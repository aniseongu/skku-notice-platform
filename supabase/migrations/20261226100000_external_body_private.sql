-- 외부 공고 본문 비공개(2026-12-23 사용자 결정), 1단계. 새 웹과 옛 웹이 모두 동작한다.
-- body_private 출처의 본문·HTML·그림·첨부·그림 글자·번역 본문은 화면에 내보내지 않는다.
-- 판정·OCR 워커와 byok 함수(service_role)는 지금처럼 읽는다. 열 권한 회수는 20261226200000에서 한다.
begin;
set local lock_timeout = '3s';

alter table public.platform_sources add column if not exists body_private boolean not null default false;
alter table public.platform_notices add column if not exists body_purged_at timestamptz;
-- 30분마다 도는 정리가 표 전체를 읽지 않게, 아직 지우지 않은 글을 출처·마감으로 찾는다.
create index if not exists platform_notices_unpurged_idx
  on public.platform_notices (source_id, deadline) where body_purged_at is null;
update public.platform_sources set body_private = true where id in ('linkareer-intern', 'jasoseol-intern');

-- 워커가 출처 행을 처음 만들어도 비공개다. 이미 있는 행의 upsert는 이 열을 보내지 않아 값이 남는다.
create function public.set_source_body_private() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.id in ('linkareer-intern', 'jasoseol-intern') then
    new.body_private := true;
  end if;
  return new;
end $$;
revoke all on function public.set_source_body_private() from public, anon, authenticated;
create trigger platform_sources_body_private before insert on public.platform_sources
  for each row execute function public.set_source_body_private();

-- 외부 출처가 요청을 거절(403·429)했을 때 언제까지 쉬는지. 워커(service_role)만 읽고 쓴다.
-- 출처 표와 나눠 두어 출처 upsert가 덮지 않고, 화면 사용자 권한도 그대로다.
create table public.platform_source_rest (
  source_id text primary key,
  blocked_until timestamptz
);
alter table public.platform_source_rest enable row level security;
revoke all on public.platform_source_rest from public, anon, authenticated;
grant select, insert, update on public.platform_source_rest to service_role;

create function public.notice_body_private(p_notice_id text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select s.body_private from public.platform_notices n
    join public.platform_sources s on s.id = n.source_id where n.id = p_notice_id), false);
$$;
revoke all on function public.notice_body_private(text) from public, anon;
grant execute on function public.notice_body_private(text) to authenticated, service_role;

-- 로그인 화면의 본문 조회. 보이는 조건은 platform_notices의 RLS와 같다(club-flagged 제외).
create function public.get_notice_body(p_id text)
returns table (id text, body text, body_html text, images jsonb, attachments jsonb, fetched_at timestamptz, body_private boolean)
language sql stable security definer set search_path = '' as $$
  select n.id,
         case when not coalesce(s.body_private, false) then n.body end,
         case when not coalesce(s.body_private, false) then n.body_html end,
         case when coalesce(s.body_private, false) then '[]'::jsonb else n.images end,
         case when coalesce(s.body_private, false) then '[]'::jsonb else n.attachments end,
         n.fetched_at, coalesce(s.body_private, false)
    from public.platform_notices n
    left join public.platform_sources s on s.id = n.source_id
   where (select auth.uid()) is not null and n.id = p_id and n.source_id <> 'club-flagged';
$$;
revoke all on function public.get_notice_body(text) from public, anon;
grant execute on function public.get_notice_body(text) to authenticated;

-- 그림 주소와 그림 글자: 비공개 공고의 것은 읽히지 않는다. 같은 그림을 공개 공지도 쓰면 그 글자는 읽힌다.
create index if not exists platform_notice_images_content_idx
  on public.platform_notice_images (content_sha256, engine_version);
drop policy if exists "Signed-in can read notice image state" on public.platform_notice_images;
create policy "Signed-in can read notice image state" on public.platform_notice_images
  for select to authenticated using (not public.notice_body_private(notice_id));
drop policy if exists "Signed-in can read OCR cache" on public.platform_ocr_cache;
create policy "Signed-in can read OCR cache" on public.platform_ocr_cache
  for select to authenticated using (exists (
    select 1 from public.platform_notice_images i
     where i.content_sha256 = platform_ocr_cache.content_sha256 and i.engine_version = platform_ocr_cache.engine_version));

-- 번역: 제목 번역만 남긴다(사본에서 복사해 오는 경우도 같다).
create function public.strip_private_translation() returns trigger
language plpgsql set search_path = '' as $$
begin
  if public.notice_body_private(new.notice_id) then
    new.body := null;
  end if;
  return new;
end $$;
revoke all on function public.strip_private_translation() from public, anon, authenticated;
create trigger user_notice_translations_private before insert or update on public.user_notice_translations
  for each row execute function public.strip_private_translation();
update public.user_notice_translations t set body = null
  from public.platform_notices n join public.platform_sources s on s.id = n.source_id and s.body_private
 where t.notice_id = n.id and t.body is not null;

-- 졸업요건 판정의 근거 인용·직무 문구는 본인이 읽는 열이라 비공개 공고는 짧게 둔다(항목 8개, 40자).
create function public.short_private_facts(f jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(f) is distinct from 'object' then f else f
    || case when jsonb_typeof(f->'evidence') = 'array' then jsonb_build_object('evidence', coalesce((
         select jsonb_agg(case when jsonb_typeof(e->'quote') = 'string'
                               then e || jsonb_build_object('quote', left(e->>'quote', 40)) else e end order by i)
           from jsonb_array_elements(f->'evidence') with ordinality x(e, i) where i <= 8), '[]'::jsonb))
       else '{}'::jsonb end
    || case when jsonb_typeof(f->'tasks') = 'array' then jsonb_build_object('tasks', coalesce((
         select jsonb_agg(left(t, 40) order by i)
           from jsonb_array_elements_text(f->'tasks') with ordinality x(t, i) where i <= 8), '[]'::jsonb))
       else '{}'::jsonb end
  end
$$;
revoke all on function public.short_private_facts(jsonb) from public, anon;
grant execute on function public.short_private_facts(jsonb) to authenticated, service_role;

create function public.guard_private_assessment() returns trigger
language plpgsql set search_path = '' as $$
begin
  -- 본문을 지운 마감 공고는 다시 판정하지 않는다. 판정 시각만 새로 찍어 다음 후보에 자리를 넘긴다.
  -- updated_at은 그대로 둔다(웹이 다시 받지 않게). 그래서 이 트리거는 _touch 뒤에 돌아야 한다(이름 순서).
  if tg_op = 'UPDATE' and old.status = 'READY' and new.status = 'PENDING'
     and exists (select 1 from public.platform_notices n where n.id = new.notice_id and n.body_purged_at is not null) then
    new := old;
    new.assessed_at := now();
    return new;
  end if;
  if new.facts is not null and public.notice_body_private(new.notice_id) then
    new.facts := public.short_private_facts(new.facts);
  end if;
  return new;
end $$;
revoke all on function public.guard_private_assessment() from public, anon, authenticated;
create trigger user_notice_graduation_assessments_zz_private before insert or update
  on public.user_notice_graduation_assessments for each row execute function public.guard_private_assessment();

alter table public.user_notice_graduation_assessments disable trigger user_notice_graduation_assessments_touch;
update public.user_notice_graduation_assessments a set facts = public.short_private_facts(a.facts)
  from public.platform_notices n join public.platform_sources s on s.id = n.source_id and s.body_private
 where a.notice_id = n.id and a.facts is distinct from public.short_private_facts(a.facts);
alter table public.user_notice_graduation_assessments enable trigger user_notice_graduation_assessments_touch;

create or replace function public.notice_matched_words(p_notice_id text, p_title text, p_body text, p_words text[])
returns text[]
language plpgsql stable set search_path = '' as $$
declare
  words text[];
  norm text;
begin
  words := array(select distinct btrim(word) from unnest(coalesce(p_words, '{}'::text[])) word where btrim(word) <> '');
  if cardinality(words) = 0 then
    return '{}'::text[];
  end if;
  -- 비공개 공고는 제목에서만 찾는다. 알림(소리·문구·수정 알림·마감 알림)과 화면이 같은 함수를 써서,
  -- 키워드를 바꿔 가며 본문이나 그림 글자를 떠볼 수 없다.
  if exists (select 1 from public.platform_notices n join public.platform_sources s on s.id = n.source_id
             where n.id = p_notice_id and s.body_private) then
    p_body := null;
    p_notice_id := null;
  end if;
  norm := regexp_replace(lower(coalesce(p_title || ' ' || coalesce(p_body, ''), '')), '\s+', '', 'g');
  return (
    select coalesce(array_agg(k.bw order by k.bw), '{}'::text[])
    from unnest(words) as k(bw)
    where not exists (select 1 from unnest(regexp_split_to_array(k.bw, '\s+')) token
                      where not public.keyword_token_in_text(token, norm))
      or exists (select 1 from public.platform_notice_images image
        join public.platform_ocr_cache cache on cache.content_sha256 = image.content_sha256
          and cache.engine_version = image.engine_version
        where image.notice_id = p_notice_id and image.status = 'ready'
          and exists (select 1 from public.platform_notices n where n.id = p_notice_id and n.images ? image.image_url)
          and public.keyword_in_text(k.bw, cache.extracted_text))
  );
end $$;

-- 공유 링크 한 건: 비공개 공고는 제목·출처·마감·원문 주소만 준다. 반환 열이 늘어 다시 만든다.
drop function public.get_public_notice(text);
create function public.get_public_notice(p_id text)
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
  coop boolean,
  body_private boolean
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
           n.posted_on, n.deadline,
           case when not s.body_private then n.body end,
           case when not s.body_private then n.body_html end,
           coalesce((
             select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
               'name', file.value ->> 'name', 'url', file.value ->> 'url',
               'type', file.value ->> 'type', 'size', file.value ->> 'size'
             )) order by file.position)
               from jsonb_array_elements(n.attachments) with ordinality as file(value, position)
              where not s.body_private
                and jsonb_typeof(file.value -> 'name') = 'string'
                and jsonb_typeof(file.value -> 'url') = 'string'
                and file.value ->> 'url' ~* '^https?://'
           ), '[]'::jsonb), s.coop, s.body_private
      from public.platform_notices n
      join public.platform_sources s on s.id = n.source_id
     where n.id = p_id
       and not s.club
       and (n.expires_at is null or n.expires_at >= now());
end;
$$;
revoke all on function public.get_public_notice(text) from public;
grant execute on function public.get_public_notice(text) to anon, authenticated;

-- 사이트맵과 RSS에서 비공개 공고를 뺀다(권한은 그대로).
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
     where not s.club and not s.body_private and (n.expires_at is null or n.expires_at >= now())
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
   where not s.club and not s.body_private and (n.expires_at is null or n.expires_at >= now())
   order by coalesce(n.changed_at, n.posted_on::timestamptz) desc, n.id
   limit 50;
$$;

-- 마감 뒤 본문 정리(수집 워커가 이미 부르는 정리 함수에 더해 요청 수는 늘지 않는다).
create or replace function public.set_notice_dup_key() returns trigger
language plpgsql set search_path to '' as $$
declare t text; ext boolean; is_coop boolean; is_club boolean; pre text; flat text; ocr text; flat_ocr text;
begin
  -- 마감 뒤 본문을 지울 때는 중복 열쇠를 그대로 둔다(사본이 새 글로 되살아나지 않게).
  if current_setting('app.body_purge', true) = 'on' then
    return new;
  end if;
  select coalesce(s.external, false), coalesce(s.coop, false), coalesce(s.club, false)
    into ext, is_coop, is_club from public.platform_sources s where s.id = new.source_id;
  if coalesce(is_coop, false) then
    new.dup_key := null;
    new.dup_text_key := null;
    return new;
  end if;
  t := regexp_replace(lower(coalesce(new.title, '')), '[^0-9a-z가-힣]+', '', 'g');
  if coalesce(is_club, false) then
    new.dup_text_key := null;
    if new.dup_key is null and length(t) >= 8 then
      new.dup_key := 'c:' || t || ':' || coalesce(to_char(new.deadline at time zone 'Asia/Seoul', 'YYYYMMDD'), '');
    end if;
    return new;
  end if;
  pre := case when coalesce(ext, false) then 'x:' else 's:' end;
  flat := regexp_replace(coalesce(new.body, ''), '\s+', '', 'g');
  new.dup_key := case when length(t) >= 8 then pre || t else null end;
  new.dup_text_key := null;
  if length(flat) >= 40 then
    new.dup_text_key := pre || 'b' || md5(left(flat, 400));
  else
    select string_agg(c.extracted_text, ' ' order by i.image_url) into ocr
      from (select * from public.platform_notice_images where notice_id = new.id and status = 'ready' order by image_url limit 3) i
      join public.platform_ocr_cache c on c.content_sha256 = i.content_sha256 and c.engine_version = i.engine_version;
    flat_ocr := regexp_replace(coalesce(ocr, ''), '\s+', '', 'g');
    if length(flat_ocr) >= 40 then new.dup_text_key := pre || 'o' || md5(left(flat_ocr, 400)); end if;
  end if;
  return new;
end $$;

create or replace function public.invalidate_changed_notice_ai() returns trigger
language plpgsql set search_path to '' as $$
begin
  if current_setting('app.body_purge', true) = 'on' then
    return null;
  end if;
  -- 지웠던 본문을 다시 받은 것은 고친 것이 아니다(제목이 그대로면 판정·번역을 남긴다).
  if old.body_purged_at is not null and new.title is not distinct from old.title then
    return null;
  end if;
  if (new.body is distinct from old.body
      and (old.body is not null or nullif(btrim(new.body), '') is not null))
     or new.title is distinct from old.title then
    delete from public.user_notice_judgments where notice_id = new.id;
    delete from public.user_notice_translations where notice_id = new.id;
  end if;
  return null;
end $$;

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
  closed text[];
  shas text[];
begin
  -- 마감이 지난 본문 비공개 공고의 본문류와 그림 글자를 지운다. 제목·마감·요약·판정은 남는다.
  -- fetched_at·changed_at을 그대로 두어 다시 받기와 '수정됨' 알림이 없고, app.body_purge 표시로 판정 삭제와 중복 열쇠 변경을 막는다.
  select coalesce(array_agg(x.id), '{}') into closed from (
    select n.id from public.platform_notices n
    join public.platform_sources s on s.id = n.source_id and s.body_private
    where n.deadline is not null and n.deadline < now()
      and n.body_purged_at is null
    order by n.deadline
    limit greatest(p_limit, 0)
  ) x;
  if cardinality(closed) > 0 then
    perform set_config('app.body_purge', 'on', true);
    update public.platform_notices
       set body = null, body_html = null, images = '[]'::jsonb, attachments = '[]'::jsonb, body_purged_at = now()
     where id = any(closed);
    perform set_config('app.body_purge', '', true);
    -- 다시 판정을 기다리던 행은 빈 본문으로 덮이지 않게 이전 결과로 되돌린다.
    update public.user_notice_graduation_assessments set status = 'READY'
     where notice_id = any(closed) and status = 'PENDING' and assessed_at is not null;
    select coalesce(array_agg(distinct i.content_sha256) filter (where i.content_sha256 is not null), '{}') into shas
      from public.platform_notice_images i where i.notice_id = any(closed);
    delete from public.platform_notice_images where notice_id = any(closed);
    -- 다른 공지가 같은 그림을 쓰면 글자는 남긴다.
    delete from public.platform_ocr_cache c where c.content_sha256 = any(shas)
      and not exists (select 1 from public.platform_notice_images i
                      where i.content_sha256 = c.content_sha256 and i.engine_version = c.engine_version);
  end if;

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
                            'saved_deadline_reminders', saved_reminders, 'ops_run_events', ops_events, 'ops_ai_days', ops_ai,
                            'private_bodies', cardinality(closed));
end $$;

notify pgrst, 'reload schema';
commit;

-- 외부 출처의 거절(BlockedError)과 쉼(RestingError)을 관리자가 구별하게 오류 종류만 늘린다(나머지는 그대로).
create or replace function public.admin_record_ops_run(
  p_worker text, p_started_at timestamptz, p_finished_at timestamptz, p_run jsonb
) returns void
language plpgsql security definer set search_path = '' set lock_timeout = '500ms' as $$
declare
  stage text := p_run->>'stage';
  kind text := p_run->>'kind';
  sqlstate_code text := p_run->>'sqlstate';
  duration bigint := (p_run->>'duration_ms')::bigint;
  candidate bigint := (p_run->>'candidate_ms')::bigint;
  invocation text := case when p_run->>'invocation_id' ~ '^[0-9a-f]{32}$' then p_run->>'invocation_id' end;
  failure jsonb;
  boards jsonb;
  details jsonb;
  rechecks jsonb;
  gone_404 integer := 0;
  gone_410 integer := 0;
  cleaned jsonb;
  purge jsonb := p_run->'purge';
  purge_at timestamptz;
  sqlstates constant text[] := array['22023', '23503', '23505', '25006', '40001', '40P01', '42501',
    '53300', '55P03', '57014', '57P01', '08000', '08003', '08006'];
  error_kinds constant text[] := array['StoreError', 'StoreTimeout', 'StoreTransportError',
    'FetchError', 'ParseError', 'BoardProbeError', 'ValueError', 'TypeError', 'KeyError', 'OSError',
    'YAMLError', 'OtherError', 'BlockedError', 'RestingError'];
begin
  if p_worker is null or p_worker not in
       ('crawl', 'jasoseol', 'ocr', 'judge', 'push', 'canvas', 'gcal', 'indexnow', 'api', 'status', 'sampler')
     or p_started_at is null or p_finished_at is null or p_finished_at < p_started_at
     or not isfinite(p_started_at) or not isfinite(p_finished_at)
     or jsonb_typeof(p_run) is distinct from 'object' or octet_length(p_run::text) > 16000 then
    raise exception 'invalid_ops_run' using errcode = '22023';
  end if;
  if kind is not null then
    if stage is null or stage not in ('configuration', 'board_collection', 'candidate_lookup', 'claim',
         'notice_delivery', 'delivery_record', 'deferred', 'canvas', 'required', 'saved_deadline', 'feedback',
         'snapshot_collect', 'snapshot_save', 'systemd', 'sample', 'canvas_send', 'feedback_mail') then
      stage := null;
    end if;
    if not (kind = any(error_kinds))
       and kind not in ('BoardFailures', 'DeliveryFailed', 'Timeout', 'Killed', 'ExitCode', 'UnitFailure', 'SampleMissing') then
      kind := 'OtherError';
    end if;
    failure := jsonb_build_object('at', p_finished_at, 'stage', stage, 'kind', kind,
      'sqlstate', case when sqlstate_code = any(sqlstates) then sqlstate_code end,
      'duration_ms', duration, 'candidate_ms', candidate);
    if p_run->>'partial' = 'true' then
      failure := failure || '{"partial":true}'::jsonb;
    end if;
  end if;

  insert into public.admin_ops_workers as w
    (worker, started_at, finished_at, duration_ms, candidate_ms, last_success_at, failure_started_at, last_failure,
     invocation_id)
  values (p_worker, p_started_at, p_finished_at, duration, candidate,
          case when kind is null then p_finished_at end,
          case when kind is not null then p_started_at end, failure, invocation)
  on conflict (worker) do update set
    started_at = greatest(w.started_at, excluded.started_at),
    finished_at = case when excluded.started_at >= w.started_at then excluded.finished_at else w.finished_at end,
    duration_ms = case when excluded.started_at >= w.started_at then excluded.duration_ms else w.duration_ms end,
    candidate_ms = case when excluded.started_at >= w.started_at then excluded.candidate_ms else w.candidate_ms end,
    prev_success_at = case when excluded.last_success_at > coalesce(w.last_success_at, '-infinity')
                           and excluded.started_at > w.started_at then w.last_success_at else w.prev_success_at end,
    invocation_id = case when excluded.started_at >= w.started_at then excluded.invocation_id else w.invocation_id end,
    last_success_at = greatest(w.last_success_at, excluded.last_success_at),
    failure_started_at = greatest(w.failure_started_at, excluded.failure_started_at),
    last_failure = case when w.failure_started_at is null or excluded.failure_started_at > w.failure_started_at
                        then coalesce(excluded.last_failure, w.last_failure) else w.last_failure end
  where excluded.started_at > w.started_at
     or (coalesce(p_run->>'stage', '') <> 'systemd' and (
          excluded.last_success_at > coalesce(w.last_success_at, '-infinity')
          or excluded.failure_started_at > coalesce(w.failure_started_at, '-infinity')));

  if p_worker = 'push' then
    gone_404 := greatest((p_run->>'expired_404')::integer, 0);
    gone_410 := greatest((p_run->>'expired_410')::integer, 0);
  elsif p_worker in ('crawl', 'jasoseol') and jsonb_typeof(p_run->'board_failures') = 'object' then
    -- The keys are public board slugs and the values are fixed exception names.
    select jsonb_object_agg(b.key, b.value) into boards
    from jsonb_each_text(p_run->'board_failures') b
    where b.key ~ '^[a-z0-9][a-z0-9-]{0,79}$' and b.value = any(error_kinds);
  end if;
  if p_worker in ('crawl', 'jasoseol') then
    -- Notice body/recheck failure counts per public board slug (counts only, bounded).
    if jsonb_typeof(p_run->'detail_failures') = 'object' then
      select jsonb_object_agg(b.key, least(b.value::bigint, 100000)) into details
      from jsonb_each_text(p_run->'detail_failures') b
      where b.key ~ '^[a-z0-9][a-z0-9-]{0,79}$' and b.value ~ '^[0-9]{1,9}$' and b.value::bigint > 0;
    end if;
    if jsonb_typeof(p_run->'recheck_failures') = 'object' then
      select jsonb_object_agg(b.key, least(b.value::bigint, 100000)) into rechecks
      from jsonb_each_text(p_run->'recheck_failures') b
      where b.key ~ '^[a-z0-9][a-z0-9-]{0,79}$' and b.value ~ '^[0-9]{1,9}$' and b.value::bigint > 0;
    end if;
  end if;
  if gone_404 > 0 or gone_410 > 0 or boards is not null or details is not null or rechecks is not null then
    insert into public.admin_ops_run_events
      (worker, started_at, finished_at, expired_404, expired_410, board_failures, detail_failures, recheck_failures)
    values (p_worker, p_started_at, p_finished_at, gone_404, gone_410, coalesce(boards, '{}'::jsonb),
            coalesce(details, '{}'::jsonb), coalesce(rechecks, '{}'::jsonb))
    on conflict (worker, started_at) do nothing;
  end if;

  if p_worker = 'crawl' and jsonb_typeof(purge->'ok') = 'boolean' then
    purge_at := (purge->>'at')::timestamptz;
    if (purge->>'ok')::boolean then
      select coalesce(jsonb_object_agg(c.key, c.value), '{}'::jsonb) into cleaned
      from jsonb_each(coalesce(purge->'counts', '{}'::jsonb)) c
      where c.key in ('notices', 'expired', 'ocr_cache', 'canvas_alerts', 'old_tombstones', 'team', 'qe',
                      'saved_deadline_reminders', 'ops_run_events', 'ops_ai_days')
        and jsonb_typeof(c.value) = 'number' and c.value::text ~ '^[0-9]{1,10}$';
      cleaned := jsonb_build_object('ok', true, 'counts', cleaned,
        'deleted', (select coalesce(sum(c.value::text::bigint), 0) from jsonb_each(cleaned) c));
    else
      cleaned := jsonb_build_object('ok', false, 'kind', case when purge->>'kind' = any(error_kinds)
        then purge->>'kind' else 'OtherError' end,
        'sqlstate', case when purge->>'sqlstate' = any(sqlstates) then purge->>'sqlstate' end);
    end if;
    insert into public.admin_ops_storage as s (id, purged_at, purge_result) values (1, purge_at, cleaned)
    on conflict (id) do update set purged_at = excluded.purged_at, purge_result = excluded.purge_result
      where excluded.purged_at > s.purged_at;

    -- Called by the regular crawl (twice an hour). Never run this from a dashboard or sample poll.
    begin
      update public.admin_ops_storage
        set measured_at = clock_timestamp(), bytes = pg_database_size(current_database())
        where id = 1 and (measured_at is null or measured_at <= now() - interval '1 hour');
    exception when query_canceled or others then
      raise warning 'admin ops database size recording failed';
    end;
  end if;
end $$;
revoke all on function public.admin_record_ops_run(text, timestamptz, timestamptz, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.admin_record_ops_run(text, timestamptz, timestamptz, jsonb) to service_role;

-- 비공개 공고는 번역 결과의 본문을 버리므로 제목만 번역한다(제목이 영어일 때만). 본문을 지운 공고는 영어로 바뀌어 보여도 빼고,
-- 기다리는 쪽(목록·알림)도 같은 규칙이다. 나머지 조건은 그대로다.
create or replace function public.list_byok_pending_translation(p_user_id uuid, p_limit integer default 3)
returns table (notice_id text, title text, body text, attempts integer)
language sql stable set search_path = '' as $$
  select n.id, n.title, case when coalesce(s.body_private, false) then '' else n.body end, coalesce(t.attempts, 0)
  from public.user_byok_keys k
  join public.platform_notices n on n.fetched_at is not null and n.is_english and n.body_purged_at is null
    and not exists (select 1 from public.platform_sources cs where cs.id = n.source_id and cs.club)
  left join public.platform_sources s on s.id = n.source_id
  left join public.user_notice_translations t on t.user_id = k.user_id and t.notice_id = n.id
  where k.user_id = p_user_id and k.disabled_at is null
    and t.title is null and coalesce(t.attempts, 0) < 2
    and (not coalesce(s.body_private, false)
         or (n.title !~ '[ᄀ-ᇿ㄰-㆏가-힣]' and length(regexp_replace(n.title, '[^A-Za-z]', '', 'g')) >= 20))
    -- 같은 공지를 먼저 감지한 사본이 있으면 번역하지 않는다(대표 글 하나만)
    and not public.dup_loser(n.id, p_user_id)
  order by n.first_seen desc, n.id
  limit least(greatest(coalesce(p_limit, 3), 1), 3);
$$;
CREATE OR REPLACE FUNCTION public.notice_ai_waiting(p_user uuid, p_notice text)
 RETURNS boolean
 LANGUAGE sql
 STABLE COST 500
 SET search_path TO ''
AS $function$
  select coalesce((
    select
      (not coalesce(s.club, false) or public.club_ai_target(p_user, n.id)) and not (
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
        -- 아래 졸업요건·번역은 동아리 글에 없다.
        -- 졸업요건: AI 한도·장애로 AI 없이 끝난 결과는 다시 확인할 때까지 기다린다(판정 워커가 12시간 뒤 재시도).
        or (not coalesce(s.club, false) and (
        (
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
          and n.is_english and n.body_purged_at is null
          and (not coalesce(s.body_private, false)
               or (n.title !~ '[ᄀ-ᇿ㄰-㆏가-힣]' and length(regexp_replace(n.title, '[^A-Za-z]', '', 'g')) >= 20))
        )
        ))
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
    and (not coalesce(s.club, false) or public.club_ai_target(pair.user_id, n.id))
    and (n.deadline is null or n.deadline >= now() + interval '24 hours')
    and not public.dup_loser(n.id, pair.user_id)
    and (
      -- 학교 글 판정
      (not coalesce(s.external, false) and k.user_id is not null and coalesce(pref.ai_enabled, true)
       and j.user_id is null)
      -- 외부 공고 판정
      or (coalesce(s.external, false) and coalesce(pref.ai_enabled, true) and j.user_id is null
          and public.active_ai_key_since(pair.user_id) is not null)
      -- 아래 졸업요건·번역은 동아리 글에 없다.
      -- 졸업요건 재시도, 진행 중인 요청, 곧 요청이 만들어질 글
      or (not coalesce(s.club, false) and (
      (a.ai_status in ('limit', 'unavailable') and coalesce(pref.ai_enabled, true)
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
          and n.is_english and n.body_purged_at is null
          and (not coalesce(s.body_private, false)
               or (n.title !~ '[ᄀ-ᇿ㄰-㆏가-힣]' and length(regexp_replace(n.title, '[^A-Za-z]', '', 'g')) >= 20)))
      ))
    );
$$;

-- 마감이 앞으로 늘어난 정리 공고는 다음 수집에서 본문을 다시 받는다. 표시는 본문을 받은 때 지운다
-- (그때까지는 빈 본문으로 판정·번역하지 않는다).
create function public.refetch_extended_notice() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.deadline is distinct from old.deadline and (new.deadline is null or new.deadline > now()) then
    new.fetched_at := null;
  elsif old.fetched_at is null and new.fetched_at is not null then
    new.body_purged_at := null;
  end if;
  return new;
end $$;
revoke all on function public.refetch_extended_notice() from public, anon, authenticated;
create trigger platform_notices_refetch_extended before update on public.platform_notices
  for each row when (old.body_purged_at is not null) execute function public.refetch_extended_notice();

-- 본문을 지운 공고는 문구 재판정 대상에서 뺀다(나머지는 그대로).
create or replace function public.requeue_graduation_matching(p_pattern text, p_limit integer default 200)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  affected integer;
begin
  if p_pattern is null or btrim(p_pattern) = '' then
    return 0;
  end if;
  with target as (
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    join public.platform_notices n on n.id = a.notice_id
    cross join lateral (
      select concat_ws(E'\n', n.title, n.body, (
        select string_agg(c.extracted_text, E'\n')
        from public.platform_notice_images i
        join public.platform_ocr_cache c on c.content_sha256 = i.content_sha256 and c.engine_version = i.engine_version
        where i.notice_id = n.id and i.status = 'ready'
      )) as text
    ) t
    where a.status = 'READY' and n.body_purged_at is null and t.text ~* p_pattern
    order by n.first_seen desc
    limit least(greatest(coalesce(p_limit, 200), 1), 5000)
  ), updated as (
    update public.user_notice_graduation_assessments a
    set status = 'PENDING', input_hash = null
    from target
    where a.user_id = target.user_id and a.notice_id = target.notice_id
    returning 1
  )
  select count(*) into affected from updated;
  return affected;
end;
$$;
revoke all on function public.requeue_graduation_matching(text, integer) from public, anon, authenticated;
grant execute on function public.requeue_graduation_matching(text, integer) to service_role;

-- 비공개 공고의 요약·이유가 본문(그림 글자 포함)을 40자 넘게 그대로 옮긴 줄은 39자에서 자른다.
-- 저장할 때만 보므로 판정 결과와 AI 호출 수는 달라지지 않는다. 워커(Python)와 요약 함수(byok) 저장이 모두 지난다.
create function public.cut_copied_lines(p_text text, p_source text) returns text
language sql immutable set search_path = '' as $$
  select case when coalesce(p_text, '') = '' or coalesce(p_source, '') = '' then p_text else (
    select string_agg(case when exists (
             select 1 from generate_series(1, char_length(l.flat) - 39) i where position(substr(l.flat, i, 40) in p_source) > 0)
           then left(l.flat, 39) || '…' else l.line end, E'\n' order by l.n)
      from (select line, n, regexp_replace(line, '\s+', ' ', 'g') as flat
              from unnest(string_to_array(p_text, E'\n')) with ordinality x(line, n)) l) end
$$;
create function public.private_notice_text(p_notice_id text) returns text
language sql stable set search_path = '' as $$
  select regexp_replace(concat_ws(' ', n.body, (
           select string_agg(c.extracted_text, ' ') from public.platform_notice_images i
           join public.platform_ocr_cache c on c.content_sha256 = i.content_sha256 and c.engine_version = i.engine_version
           where i.notice_id = n.id and i.status = 'ready')), '\s+', ' ', 'g')
  from public.platform_notices n
  join public.platform_sources s on s.id = n.source_id and s.body_private
  where n.id = p_notice_id
$$;
create function public.guard_private_judgment_text() returns trigger
language plpgsql set search_path = '' as $$
declare
  source text := public.private_notice_text(new.notice_id);
begin
  if source <> '' then
    new.summary := public.cut_copied_lines(new.summary, source);
    new.reason := public.cut_copied_lines(new.reason, source);
  end if;
  return new;
end $$;
create function public.guard_private_summary_text() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.summary := public.cut_copied_lines(new.summary, public.private_notice_text(new.notice_id));
  return new;
end $$;
revoke all on function public.cut_copied_lines(text, text), public.private_notice_text(text),
  public.guard_private_judgment_text(), public.guard_private_summary_text() from public, anon, authenticated;
grant execute on function public.cut_copied_lines(text, text), public.private_notice_text(text) to service_role;
create trigger user_notice_judgments_private_text before insert or update of summary, reason
  on public.user_notice_judgments for each row execute function public.guard_private_judgment_text();
create trigger user_notice_summaries_private_text before insert or update of summary
  on public.user_notice_summaries for each row execute function public.guard_private_summary_text();

alter table public.user_notice_judgments disable trigger user_notice_judgments_touch;
update public.user_notice_judgments j set summary = j.summary, reason = j.reason
  from public.platform_notices n join public.platform_sources s on s.id = n.source_id and s.body_private
 where j.notice_id = n.id;
alter table public.user_notice_judgments enable trigger user_notice_judgments_touch;
update public.user_notice_summaries u set summary = u.summary
  from public.platform_notices n join public.platform_sources s on s.id = n.source_id and s.body_private
 where u.notice_id = n.id;
