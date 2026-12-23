-- 동아리·학회 모집 글도 학교 공지처럼 사용자 본인 키로 판정·요약·마감을 만든다(본문이 있는 출처만 남았다).
-- 대상은 내 목록에 나오는 글(구독한 동아리 게시판 또는 관심 동아리)이고, 숨긴 글·마감한 글은 뺀다.
-- 판정 대기열(list_byok_pending_school)과 목록·알림의 대기 규칙(notice_ai_waiting, notice_ai_waiting_pairs),
-- 채우기 개수(my_byok_backfill_count)를 함께 바꾼다.
-- 알림(notice_push_eligible): 동아리 글은 키워드가 맞을 때만 소리를 내고(판정으로는 내지 않음),
-- 판정이 관련 없음이면 보내지 않으며, 판정만으로 '수정됨' 알림을 만들지 않는다. 20261223200000 뒤에 적용한다.
begin;
set local lock_timeout = '3s';

create or replace function public.club_ai_target(p_user uuid, p_notice text) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1
    from public.platform_notices n
    join public.platform_sources s on s.id = n.source_id and s.club and s.id <> 'club-flagged'
    left join public.notice_club_meta m on m.notice_id = n.id
    where n.id = p_notice
      and m.flagged is null and m.closed_at is null and (m.ends_at is null or m.ends_at > now())
      and (exists (select 1 from public.user_source_subscriptions u where u.user_id = p_user and u.source_id = n.source_id)
           or exists (select 1 from public.user_club_follows f where f.user_id = p_user and f.club_id = m.club_id))
  );
$$;
revoke all on function public.club_ai_target(uuid, text) from public, anon, authenticated;
grant execute on function public.club_ai_target(uuid, text) to service_role;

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
join public.platform_sources s on s.id = n.source_id and not s.external
left join public.user_notice_judgments j on j.user_id = k.user_id and j.notice_id = n.id
left join public.user_source_subscriptions us on us.user_id = k.user_id and us.source_id = n.source_id
where k.user_id = p_user_id and k.disabled_at is null
and (not s.club or public.club_ai_target(k.user_id, n.id))
and not exists (
  select 1 from public.notice_dup_pairs d where d.id = n.id and d.twin_wins
    and (d.twin_external or exists (select 1 from public.user_source_subscriptions dus
         where dus.user_id = p_user_id and dus.source_id = d.twin_source)))   -- 같은 글을 먼저 본 다른 글이 있으면 키를 쓰지 않는다
and (j.notice_id is null or (n.deadline is null and not j.deadline_checked))
and (n.deadline >= now() or (n.deadline is null and n.first_seen >= now() - interval '30 days'))
and (n.fetched_at is not null or n.first_seen < now() - interval '6 hours')
and (nullif(btrim(n.body), '') is not null or jsonb_array_length(n.images) = 0
or (select count(*) from public.platform_notice_images i where i.notice_id = n.id
                    and (i.status = 'ready' or i.last_attempt_at >= timestamptz '9999-01-01'))
                                                                                                                       >= least(jsonb_array_length(n.images), 3)
or n.first_seen < now() - interval '6 hours')
order by s.club, (us.user_id is null), not (n.deadline is not null and n.deadline < now() + interval '14 days'), case when (n.deadline is not null and n.deadline < now() + interval '14 days') then n.deadline end, n.first_seen desc, n.id
limit least(greatest(coalesce(p_limit, 6), 1), 6);
$function$;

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
          and n.is_english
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
          and n.is_english)
      ))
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
     join public.platform_sources s on s.id = n.source_id and not s.external
     left join public.user_notice_judgments j on j.user_id = k.user_id and j.notice_id = n.id
     where k.user_id = (select auth.uid()) and k.disabled_at is null
       and (not s.club or public.club_ai_target(k.user_id, n.id))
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

create or replace view public.notice_push_eligible (
  subscription_id, user_id, endpoint, p256dh, auth_secret,
  notice_id, title, url, silent, kind, change_marker, change_kind,
  source_name, deadline, matched_words, ai_reason, deadline_kind, candidate_at
) as
  select p.device_id, p.user_id, p.endpoint, p.p256dh, p.auth_secret, p.nid, p.title, p.url,
         -- 동아리 글은 AI 판정·수정 여부로 소리를 내지 않고 키워드 규칙만 따른다. 관심 동아리의 새 모집 글만 항상 소리.
         case when fo.followed and p.k = 'new_notice' then false
              when not coalesce(ps.club, false) and (p.k = 'changed' or (p.verdict = 'relevant' and p.ai_reason is not null)) then false
              else not ((cardinality(public.notice_matched_words(p.nid, p.title, p.body, p.keywords)) > 0 or p.alert_all_new)
                        and cardinality(public.notice_matched_words(p.nid, p.title, p.body, p.excluded_keywords)) = 0) end,
         p.k, p.marker, p.ckind, p.source_name, p.deadline,
         public.notice_matched_words(p.nid, p.title, p.body, p.keywords),
         case when p.k = 'new_notice' then p.ai_reason end,
         case when p.deadline is not null then p.dkind end,
         case when p.k = 'changed' then p.changed_at else p.first_seen end
  from (
        select b.device_id, b.user_id, b.endpoint, b.p256dh, b.auth_secret, b.nid, b.title, b.url, b.first_seen, b.changed_at, b.ckind, b.deadline, b.dkind, b.source_name, b.body, b.keywords, b.excluded_keywords, b.alert_all_new, b.verdict, b.ai_reason,
               'new_notice'::text as k, 'epoch'::timestamptz as marker
        from (
            select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
                   notice.id as nid, notice.title, notice.url, notice.first_seen, notice.changed_at, notice.change_kind as ckind,
                   coalesce(notice.deadline, school_judgment.deadline) as deadline,
                   case when notice.deadline is not null then '마감' else coalesce(school_judgment.deadline_kind, '마감') end as dkind,
                   source.name as source_name,
                   notice.body, pref.keywords, pref.excluded_keywords,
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
            left join (select k.user_id, min(k.created_at) as since from (
                 select user_id, created_at from public.user_byok_keys where disabled_at is null
                 union all
                 select user_id, created_at from public.user_ai_keys where disabled_at is null) k group by k.user_id) ai_key on ai_key.user_id = device.user_id
            left join public.user_ai_preferences ai_pref on ai_pref.user_id = device.user_id
            left join public.user_notice_judgments school_judgment
              on school_judgment.user_id = device.user_id and school_judgment.notice_id = notice.id
            -- 아래 picked는 7일 안에 처음 본 글(새 글)과 7일 안에 고친 글(수정됨)만 고른다. 그 밖의 글은 여기서 빼서
            -- 키워드 매칭 함수를 돌리지 않는다(구독한 게시판의 모든 글에 돌려 후보 조회가 5.5초 중 5.1초를 썼다).
            where notice.first_seen >= now() - interval '7 days' or notice.changed_at >= now() - interval '7 days'
        ) b
        where b.first_seen > b.since and b.first_seen >= now() - interval '7 days'
          -- 처음 수집되는 게시판이나 글 번호가 바뀐 게시판의 옛 글(게시일이 처음 저장된 날보다 3일 넘게 앞섬)은 새 글 알림에서 뺀다. 게시일이 없으면 기존대로.
          and (b.posted_on is null or b.posted_on >= (b.first_seen at time zone 'Asia/Seoul')::date - 3)
          -- 같은 공지를 먼저 감지한 다른 글이 있으면(사용자가 볼 수 있는 게시판 안에서) 알리지 않는다. 대표 글 하나만 알린다.
          and not exists (
            select 1 from public.notice_dup_pairs d where d.id = b.nid and d.twin_wins
              and (d.twin_external or exists (select 1 from public.user_source_subscriptions us
                   where us.user_id = b.user_id and us.source_id = d.twin_source and us.notifications_enabled)))
          -- 본문이 사진뿐인 글은 사진 글자(OCR)를 읽은 뒤에 알린다(같은 글인지, 어떤 내용인지 안 뒤에 한 번만). 최대 3시간.
          and (b.first_seen < now() - interval '3 hours' or not public.waiting_for_ocr(b.nid, b.first_seen))
          -- 원본(alert_priority)처럼 제목에 인턴이 있는 학교 글이 AI 판정으로 관련 없음이면 알리지 않는다(키워드가 맞아도).
          and not (b.verdict = 'not_relevant' and b.title ~* '(인턴|\mintern(ship|ships|s)?\M)')
          -- AI를 쓰는 사용자는 키워드가 맞아도 학교 글 판정이 끝난 뒤에 알린다(알림에 판정 문구를 넣기 위해). 최대 3시간 기다린 뒤에는 판정 없이 보낸다(AI 장애 대비, Gemini 장애가 70분 넘게 이어진 적이 있다).
          and (not b.has_key or b.verdict is not null
               or b.first_seen < now() - interval '3 hours')
        union all
        select b.device_id, b.user_id, b.endpoint, b.p256dh, b.auth_secret, b.nid, b.title, b.url, b.first_seen, b.changed_at, b.ckind, b.deadline, b.dkind, b.source_name, b.body, b.keywords, b.excluded_keywords, b.alert_all_new, b.verdict, b.ai_reason,
               'changed'::text, b.changed_at
        from (
            select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
                   notice.id as nid, notice.title, notice.url, notice.first_seen, notice.changed_at, notice.change_kind as ckind,
                   coalesce(notice.deadline, school_judgment.deadline) as deadline,
                   case when notice.deadline is not null then '마감' else coalesce(school_judgment.deadline_kind, '마감') end as dkind,
                   source.name as source_name,
                   notice.body, pref.keywords, pref.excluded_keywords,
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
            left join (select k.user_id, min(k.created_at) as since from (
                 select user_id, created_at from public.user_byok_keys where disabled_at is null
                 union all
                 select user_id, created_at from public.user_ai_keys where disabled_at is null) k group by k.user_id) ai_key on ai_key.user_id = device.user_id
            left join public.user_ai_preferences ai_pref on ai_pref.user_id = device.user_id
            left join public.user_notice_judgments school_judgment
              on school_judgment.user_id = device.user_id and school_judgment.notice_id = notice.id
            -- 아래 picked는 7일 안에 처음 본 글(새 글)과 7일 안에 고친 글(수정됨)만 고른다. 그 밖의 글은 여기서 빼서
            -- 키워드 매칭 함수를 돌리지 않는다(구독한 게시판의 모든 글에 돌려 후보 조회가 5.5초 중 5.1초를 썼다).
            where notice.first_seen >= now() - interval '7 days' or notice.changed_at >= now() - interval '7 days'
        ) b
        where b.changed_at is not null and b.changed_at > b.since and b.changed_at >= now() - interval '7 days'
          -- 사용자는 목록에서 대표 글만 본다. 사본이 고쳐져도 알리지 않는다(대표 글이 고쳐지면 그대로 알린다).
          -- 사본 자체를 저장했으면 저장 탭에 그 글이 보이므로 그대로 알린다.
          and (not exists (
            select 1 from public.notice_dup_pairs d where d.id = b.nid and d.twin_wins
              and (d.twin_external or exists (select 1 from public.user_source_subscriptions us
                   where us.user_id = b.user_id and us.source_id = d.twin_source and us.notifications_enabled))) or exists (
            select 1 from public.user_notice_states saved
            where saved.user_id = b.user_id and saved.notice_id = b.nid and saved.is_saved))
          and (b.verdict in ('relevant', 'maybe') or exists (
            select 1 from public.user_notice_states state
            where state.user_id = b.user_id and state.notice_id = b.nid and state.is_saved)
            or cardinality(public.notice_matched_words(b.nid, b.title, b.body, b.keywords)) > 0)
        union all
        select a.device_id, a.user_id, a.endpoint, a.p256dh, a.auth_secret, a.nid, a.title, a.url, a.first_seen, a.changed_at, a.ckind, a.deadline, a.dkind, a.source_name, a.body, a.keywords, a.excluded_keywords, a.alert_all_new, a.verdict, a.ai_reason,
               'new_notice'::text, 'epoch'::timestamptz
        from (
            select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
                   notice.id as nid, notice.title, notice.url, notice.first_seen, null::timestamptz as changed_at,
                   null::text as ckind, coalesce(notice.deadline, judgment.deadline) as deadline,
                   case when notice.deadline is not null then '마감' else coalesce(judgment.deadline_kind, '마감') end as dkind,
                   source.name as source_name,
                   null::text as body, '{}'::text[] as keywords, '{}'::text[] as excluded_keywords,
                   greatest(device.created_at, ai_key.since) as since,
                   true as has_key, false as alert_all_new, 'relevant'::text as verdict,
                   judgment.reason as ai_reason,
                   notice.posted_on
            from public.user_push_subscriptions device
            join (select k.user_id, min(k.created_at) as since from (
                 select user_id, created_at from public.user_byok_keys where disabled_at is null
                 union all
                 select user_id, created_at from public.user_ai_keys where disabled_at is null) k group by k.user_id) ai_key on ai_key.user_id = device.user_id and ai_key.since is not null
            join public.user_notice_judgments judgment
              on judgment.user_id = device.user_id and judgment.verdict = 'relevant'
            join public.platform_notices notice on notice.id = judgment.notice_id
            -- 현장실습(coop)은 한 번에 수백 건이 들어와서 새 공지 알림 후보에서 뺀다.
            join public.platform_sources source on source.id = notice.source_id and source.external and not source.coop
        ) a
        where a.first_seen > a.since and a.first_seen >= now() - interval '7 days'
          and not exists (
            select 1 from public.notice_dup_pairs d where d.id = a.nid and d.twin_wins
              and (d.twin_external or exists (select 1 from public.user_source_subscriptions us
                   where us.user_id = a.user_id and us.source_id = d.twin_source)))
          -- 처음 수집되는 게시판이나 글 번호가 바뀐 게시판의 옛 글(게시일이 처음 저장된 날보다 3일 넘게 앞섬)은 새 글 알림에서 뺀다. 게시일이 없으면 기존대로.
          and (a.posted_on is null or a.posted_on >= (a.first_seen at time zone 'Asia/Seoul')::date - 3)
          and (a.first_seen < now() - interval '3 hours' or not public.waiting_for_ocr(a.nid, a.first_seen))
        union all
        -- 관심 동아리(user_club_follows) 새 모집 공지: 게시판 알림이 꺼져 있어도 받는다. 운영진 공식 글과 블로그 글만,
        -- 숨김·종교정치 표시는 제외, 게시판 알림으로 이미 받는 기기는 제외, 사용자·기기별 동아리당 하루(한국 날짜) 2건까지.
        select f.device_id, f.user_id, f.endpoint, f.p256dh, f.auth_secret, f.nid, f.title, f.url, f.first_seen, f.changed_at, f.ckind, f.deadline, f.dkind, f.source_name, f.body, f.keywords, f.excluded_keywords, f.alert_all_new, f.verdict, f.ai_reason,
               'new_notice'::text, 'epoch'::timestamptz
        from (
            select fa.*, row_number() over (partition by fa.device_id, fa.club_key, (fa.first_seen at time zone 'Asia/Seoul')::date
                                            order by fa.first_seen, fa.nid) as rn
            from (
                select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
                       notice.id as nid, notice.title, notice.url, notice.first_seen, null::timestamptz as changed_at,
                       null::text as ckind, notice.deadline as deadline, '마감'::text as dkind,
                       source.name as source_name,
                       notice.body, pref.keywords, pref.excluded_keywords,
                       greatest(device.created_at, follow_row.created_at) as since,
                       coalesce(device.alert_all_new, false) as alert_all_new, null::text as verdict, null::text as ai_reason,
                       notice.posted_on, meta.club_id as club_key
                from public.user_push_subscriptions device
                join public.user_club_follows follow_row on follow_row.user_id = device.user_id
                join public.notice_club_meta meta on meta.club_id = follow_row.club_id and meta.flagged is null
                  and (meta.official or meta.origin = 'blog')
                join public.platform_notices notice on notice.id = meta.notice_id
                join public.platform_sources source on source.id = notice.source_id and source.club and notice.source_id <> 'club-flagged'
                left join public.user_preferences pref on pref.user_id = device.user_id
                where notice.first_seen >= now() - interval '7 days'
                  -- 관련 없음 판정 글은 하루 2건에 세지 않는다. 이미 보낸 글은 그대로 센다.
                  and not exists (select 1 from public.user_notice_judgments cj
                                   where cj.user_id = device.user_id and cj.notice_id = notice.id and cj.verdict = 'not_relevant'
                                     and not exists (select 1 from public.user_notification_history h
                                                      where h.subscription_id = device.id and h.notice_id = notice.id))
                  and not exists (select 1 from public.user_source_subscriptions board
                                  where board.user_id = device.user_id and board.source_id = notice.source_id and board.notifications_enabled)
            ) fa
        ) f
        where f.rn <= 2 and f.first_seen > f.since and f.first_seen >= now() - interval '7 days'
          and (f.posted_on is null or f.posted_on >= (f.first_seen at time zone 'Asia/Seoul')::date - 3)
          and not exists (
            select 1 from public.notice_dup_pairs d where d.id = f.nid and d.twin_wins
              and (d.twin_external or exists (select 1 from public.user_source_subscriptions us
                   where us.user_id = f.user_id and us.source_id = d.twin_source and us.notifications_enabled)))
  ) p
  join public.platform_notices pn on pn.id = p.nid
  join public.platform_sources ps on ps.id = pn.source_id
  left join public.user_preferences up on up.user_id = p.user_id
  cross join lateral (select coalesce(ps.club, false) and exists (
      select 1 from public.notice_club_meta fm join public.user_club_follows ff on ff.club_id = fm.club_id and ff.user_id = p.user_id
       -- 관심 동아리 경로와 같은 문턱: 숨기지 않은 운영진 공식 글·블로그 글만(학생 제보는 관심 동아리 대접을 받지 않는다).
       where fm.notice_id = p.nid and fm.flagged is null and (fm.official or fm.origin = 'blog')
         and pn.source_id <> 'club-flagged') as followed) fo
  where not (coalesce(ps.club, false) and exists (
          select 1 from public.user_notice_judgments cj
           where cj.user_id = p.user_id and cj.notice_id = p.nid and cj.verdict = 'not_relevant'))
    -- 동아리 글의 '수정됨'은 저장했거나 키워드가 맞을 때만(판정으로는 알리지 않는다).
    and not (coalesce(ps.club, false) and p.k = 'changed'
      and cardinality(public.notice_matched_words(p.nid, p.title, p.body, p.keywords)) = 0
      and not exists (select 1 from public.user_notice_states state
                       where state.user_id = p.user_id and state.notice_id = p.nid and state.is_saved))
    and (fo.followed or case when ps.coop then coalesce(up.notify_coop_notices, true)
             when ps.external then coalesce(up.notify_intern_notices, true)
             else coalesce(up.notify_school_notices, true) end)
    -- 다시 켠 시각 이전의 공지·수정은 보내지 않는다(밀린 알림 폭주 방지).
    and (fo.followed or case when p.k = 'changed' then p.changed_at else p.first_seen end
        >= coalesce(case when ps.coop then up.notify_coop_since
                         when ps.external then up.notify_intern_since
                         else up.notify_school_since end, '-infinity'::timestamptz));

revoke all on public.notice_push_eligible from public, anon, authenticated, service_role;

commit;
