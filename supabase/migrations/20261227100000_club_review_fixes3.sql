-- 반대 리뷰 반영(2026-12-24): 동아리 글의 중복 열쇠에 동아리를 넣고, 스스로 내린 글은 되살리지 못하게 하고,
-- 보이지 않는 글자를 지운 뒤 띄어 쓴 낱글자까지 분류한다.
begin;
set local lock_timeout = '3s';

-- 1) 중복 열쇠. 20261226100000의 정의에서 동아리 분기만 바꾼다. 중복 판정 뷰·함수는 그대로다.
create or replace function public.set_notice_dup_key() returns trigger
language plpgsql set search_path to '' as $$
declare who text; t text; ext boolean; is_coop boolean; is_club boolean; pre text; flat text; ocr text; flat_ocr text;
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
    -- 학교 공지에서 받은 열쇠(s:)는 그대로 둔다. 동아리 열쇠(c:)는 동아리를 넣어 늘 다시 만든다.
    if new.dup_key is null or new.dup_key like 'c:%' then
      select coalesce(m.club_id::text, public.club_name_key(s.club_name), s.name_key, '') into who
        from (select new.id as id) x
        left join public.notice_club_meta m on m.notice_id = x.id
        left join public.club_submissions s on s.notice_id = x.id;
      -- 목록에 있는 동아리는 번호, 없으면 다듬은 이름. 이름이 없는 수집 글은 빈 값이다.
      new.dup_key := case when length(t) >= 8
        then 'c:' || coalesce(who, '') || ':' || t || ':' || coalesce(to_char(new.deadline at time zone 'Asia/Seoul', 'YYYYMMDD'), '') end;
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

-- 동아리 번호·이름은 글 다음에 적히므로 적힐 때 열쇠를 다시 만든다.
create or replace function public.club_refresh_dup_key() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.platform_notices set title = title, dup_key = null where id = new.notice_id and dup_key like 'c:%';
  return null;
end $$;
revoke all on function public.club_refresh_dup_key() from public, anon, authenticated;
drop trigger if exists club_meta_dup_key on public.notice_club_meta;
create trigger club_meta_dup_key after insert or update of club_id on public.notice_club_meta
  for each row execute function public.club_refresh_dup_key();
drop trigger if exists club_submission_dup_key on public.club_submissions;
create trigger club_submission_dup_key after insert or update of club_name, name_key on public.club_submissions
  for each row execute function public.club_refresh_dup_key();
-- 이미 있는 동아리 글만 다시 계산한다(10여 건).
update public.platform_notices n set title = n.title, dup_key = null
  from public.platform_sources s where s.id = n.source_id and s.club and n.dup_key like 'c:%';

-- 2) 글쓴이가 스스로 내린 글
alter table public.club_submissions add column if not exists withdrawn_at timestamptz;
update public.club_submissions s set withdrawn_at = coalesce(s.hidden_at, now())
 where s.withdrawn_at is null and (
   exists (select 1 from public.club_audit_log a where a.action = 'withdraw' and a.notice_id = s.notice_id and a.actor = s.submitted_by)
   or (s.hidden_at is not null and exists (select 1 from public.notice_club_meta m where m.notice_id = s.notice_id and m.closed_via = 'author')));

create or replace function public.club_withdraw(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid();
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  perform public.club_rate(u, 'withdraw', 20);
  if not exists (select 1 from public.club_submissions where notice_id = p_notice_id and submitted_by = u) then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  update public.club_submissions set withdrawn_at = coalesce(withdrawn_at, now()) where notice_id = p_notice_id;
  perform public.club_hide(p_notice_id, 'author');
  perform public.club_audit('withdraw', null, p_notice_id, u);
end $$;
revoke all on function public.club_withdraw(text) from public, anon;
grant execute on function public.club_withdraw(text) to authenticated, service_role;

-- 3) 보이지 않는 글자(폭 0, 글자 방향, 제어, 한글 채움)를 지운다. ZWJ는 이모지를 잇는 자리에만 남긴다. 줄바꿈·탭은 그대로다.
create or replace function public.club_strip_invisible(p text) returns text
language sql immutable set search_path = '' as $$
  select regexp_replace(
    regexp_replace(coalesce(p, ''),
      '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u180E\u200B\u200C\u200E\u200F\u2028-\u202E\u2060-\u2064\u2066-\u206F\u3164\uFEFF\uFFA0]', '', 'g'),
    '(?<![\u2300-\u2BFF\uFE0F\U0001F000-\U0001FAFF])\u200D|\u200D(?![\u2300-\u2BFF\U0001F000-\U0001FAFF])', '', 'g');
$$;

create or replace function public.club_clean_text(p text) returns text
language sql immutable set search_path to '' as $$
  select nullif(btrim(regexp_replace(regexp_replace(regexp_replace(public.club_strip_invisible(p),
    'https?://\S+', '', 'gi'), '[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+', '', 'g'),
    '0\d{1,2}[-. ]?\d{3,4}[-. ]?\d{4}', '', 'g')), '');
$$;

-- 분류는 그대로 한 번, 그리고 NFKC로 바꾸고 한 글자씩 띄어 쓴 곳만 붙여 한 번 더 본다
-- (낱말 사이까지 붙이면 "학교 회장"이 걸린다).
create or replace function public.club_flag_words(p text) returns text
language sql immutable set search_path to '' as $$
  select case
    when p ~* ('선교|교회|성경|기독|예수(?!금)|복음|예배|(?<!열)(?<!전기)전도(?!성|율|체|도|사|류|관)'
               || '|(?<![A-Za-z])(?:CCC|IVF|UBF|JDM)(?![A-Za-z])|네비게이토|신앙') then 'religion'
    when p ~* ('정당(?![한하성화])|청년당|당원|정치\s*캠프|선거\s*캠프|(?:더불어)?민주당|국민의힘|정의당|진보당') then 'politics'
    else null end;
$$;

create or replace function public.club_flag_reason(p text) returns text
language sql immutable set search_path to '' as $$
  select coalesce(public.club_flag_words(p), public.club_flag_words(regexp_replace(
    public.club_strip_invisible(normalize(public.club_strip_invisible(p), NFKC)), '(?<=^\S|\s\S)\s+(?=\S(\s|$))', '', 'g')));
$$;
revoke all on function public.club_flag_words(text), public.club_flag_reason(text), public.club_strip_invisible(text) from public, anon, authenticated;
grant execute on function public.club_flag_words(text), public.club_flag_reason(text), public.club_strip_invisible(text) to service_role;

-- 4) "다시 보이기"를 보일 글: 숨겨졌고, 스스로 내린 글이 아니고, 표시 검사에 걸리지 않는 글(admin_restore_club_post와 같은 기준).
create or replace function public.club_restorable(p_notice_id text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.platform_notices n
      join public.notice_club_meta m on m.notice_id = n.id
      left join public.clubs c on c.id = m.club_id
      left join public.club_submissions s on s.notice_id = n.id
     where n.id = p_notice_id and n.source_id = 'club-flagged' and s.withdrawn_at is null and m.flagged is null and c.flagged is null
       and public.club_flag_reason(coalesce(n.title, '') || ' ' || coalesce(n.body, '') || ' ' || coalesce(c.name || ' ' || coalesce(c.op_summary, ''), '')) is null);
$$;
revoke all on function public.club_restorable(text) from public, anon, authenticated;
grant execute on function public.club_restorable(text) to service_role;

create or replace function public.admin_restore_club_post(p_notice_id text, p_source_id text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare m public.notice_club_meta; n public.platform_notices; flag text; actor uuid := (select auth.uid());
begin
  perform public.admin_require();
  if p_source_id is null or p_source_id not in ('club-campus', 'club-federation') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  select * into m from public.notice_club_meta where notice_id = p_notice_id for update;
  select * into n from public.platform_notices where id = p_notice_id for update;
  if m.notice_id is null or n.id is null or n.source_id <> 'club-flagged' then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.club_submissions s where s.notice_id = p_notice_id and s.withdrawn_at is not null) then
    raise exception 'club_withdrawn' using errcode = 'P0001';
  end if;
  flag := coalesce(
    public.club_flag_reason(coalesce(n.title, '') || ' ' || coalesce(n.body, '') || ' ' ||
      coalesce((select c.name || ' ' || coalesce(c.op_summary, '') from public.clubs c where c.id = m.club_id), '')),
    m.flagged, (select c.flagged from public.clubs c where c.id = m.club_id));
  if flag is not null then
    update public.notice_club_meta set flagged = flag where notice_id = p_notice_id;
    perform public.club_audit('restore_blocked_flag', m.club_id, p_notice_id, actor);
    return false;
  end if;
  update public.platform_notices set source_id = p_source_id where id = p_notice_id;
  update public.club_submissions set hidden_at = null where notice_id = p_notice_id;
  perform public.club_audit('restore', m.club_id, p_notice_id, actor);
  return true;
end $$;
revoke all on function public.admin_restore_club_post(text, text) from public, anon;
grant execute on function public.admin_restore_club_post(text, text) to authenticated, service_role;

drop function if exists public.admin_list_reported_club_posts();

create function public.admin_list_reported_club_posts()
returns table (notice_id text, title text, club_name text, official boolean, origin text, report_count integer,
               last_reported_at timestamptz, needs_review boolean, hidden boolean, restorable boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select r.notice_id, n.title, c.name, m.official, m.origin, count(*)::int, max(r.created_at), coalesce(v.needs_review, false), n.source_id = 'club-flagged',
         public.club_restorable(r.notice_id)
    from public.club_reports r
    join public.platform_notices n on n.id = r.notice_id
    join public.notice_club_meta m on m.notice_id = r.notice_id
    left join public.club_report_review v on v.notice_id = r.notice_id
    left join public.clubs c on c.id = m.club_id
   where (m.origin <> 'submitted' or m.official) and r.created_at > coalesce(v.reviewed_at, '-infinity'::timestamptz)
   group by r.notice_id, n.title, c.name, m.official, m.origin, v.needs_review, n.source_id
   order by coalesce(v.needs_review, false) desc, max(r.created_at) desc limit 100;
end $$;
revoke all on function public.admin_list_reported_club_posts() from public, anon;
grant execute on function public.admin_list_reported_club_posts() to authenticated, service_role;

drop function if exists public.admin_list_new_club_posts();
create or replace function public.admin_list_new_club_posts()
returns table (notice_id text, title text, club_name text, category text, body text, flagged boolean, hidden boolean, official boolean, created_at timestamptz, restorable boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select q.notice_id, n.title, coalesce(c.name, s.club_name), n.category, left(n.body, 600), m.flagged is not null,
         n.source_id = 'club-flagged', m.official, q.created_at, public.club_restorable(q.notice_id)
    from public.club_admin_alerts q
    join public.platform_notices n on n.id = q.notice_id
    join public.notice_club_meta m on m.notice_id = q.notice_id
    join public.club_submissions s on s.notice_id = q.notice_id
    left join public.clubs c on c.id = m.club_id
   where q.created_at >= statement_timestamp() - interval '7 days'
   order by q.created_at desc limit 30;
end $$;
revoke all on function public.admin_list_new_club_posts() from public, anon;
grant execute on function public.admin_list_new_club_posts() to authenticated, service_role;

notify pgrst, 'reload schema';
commit;
