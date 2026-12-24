-- 동아리·학회 모집 알림을 성균관대 공지 알림에서 떼어 낸다. 뷰 본문은 20261223400000과 같고 마지막 알림 종류 조건만 바뀐다.
begin;

-- 처음 적용한 시각을 한 번만 새긴다(다시 실행해도 그대로). 이보다 앞선 동아리 글은 새로 풀리지 않는다.
do $do$
begin
  if to_regprocedure('public.club_notify_split_at()') is null then
    execute format('create function public.club_notify_split_at() returns timestamptz language sql immutable as %L',
                   format('select %L::timestamptz', now()));
  end if;
end $do$;
revoke all on function public.club_notify_split_at() from public, anon, authenticated;
grant execute on function public.club_notify_split_at() to service_role;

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
    -- 동아리 글은 성균관대 공지 알림을 꺼도 자기 스위치(게시판 구독의 알림)만 따른다. 새로 풀리는 것은 적용 뒤의 글만이다.
    and (fo.followed
         or (ps.club and case when p.k = 'changed' then p.changed_at else p.first_seen end >= public.club_notify_split_at())
         or (case when ps.coop then coalesce(up.notify_coop_notices, true)
                  when ps.external then coalesce(up.notify_intern_notices, true)
                  else coalesce(up.notify_school_notices, true) end
             -- 다시 켠 시각 이전의 공지·수정은 보내지 않는다(밀린 알림 폭주 방지).
             and case when p.k = 'changed' then p.changed_at else p.first_seen end
                 >= coalesce(case when ps.coop then up.notify_coop_since
                                  when ps.external then up.notify_intern_since
                                  else up.notify_school_since end, '-infinity'::timestamptz)));



revoke all on public.notice_push_eligible from public, anon, authenticated, service_role;

commit;
