-- 알림 종류별 끄고 켜기(2026-12-10): 성균관대 공지 / 현장실습 / 인턴 공고를 계정 단위로 각각 끈다.
-- 종류는 웹 TABS의 kindOf와 같은 규칙이다: platform_sources.coop = 현장실습, external(coop 아님) = 인턴 공고, 그 밖 = 성균관대 공지.
-- 끈 종류의 새 공지·수정됨 알림과 조용한 시간 묶음 알림을 거른다. notice_push_eligible 한 곳에서 거르므로
-- 후보 조회(list_notice_push_candidates), 조용한 시간 보관(defer_quiet_pushes), 보낼 때의 재확인(claim_deferred_pushes)이 모두 따른다.
-- 저장 공지 마감 알림(saved_deadline_push_eligible)·질문 답·팀 활동·필수 정보 알림은 이 스위치의 대상이 아니다.
-- 끈 종류를 다시 켤 때 그동안 밀린 공지가 한꺼번에 나가지 않게, false→true가 되는 순간(서버 시계)을 *_since에 기록하고
-- 그 시각 이전의 새 공지(first_seen)·수정(changed_at)은 후보에서 뺀다. 한 번도 끈 적 없으면 제한 없음.
-- 뷰의 직전 정의는 20261130110000이고, 의존 뷰 notice_push_unclaimed·notice_push_ready는 20261206010000이다. 멱등이다.
begin;

alter table public.user_preferences
  add column if not exists notify_school_notices boolean not null default true,
  add column if not exists notify_coop_notices boolean not null default true,
  add column if not exists notify_intern_notices boolean not null default true,
  add column if not exists notify_school_since timestamptz,
  add column if not exists notify_coop_since timestamptz,
  add column if not exists notify_intern_since timestamptz;

-- 다시 켠 시각은 서버가 정한다. 사용자가 *_since를 직접 쓰거나 지워도 값은 바뀌지 않는다(켜는 순간에만 기록).
create or replace function public.notify_kind_since() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.notify_school_since := null; new.notify_coop_since := null; new.notify_intern_since := null;
  else
    new.notify_school_since := case when old.notify_school_notices = false and new.notify_school_notices then now() else old.notify_school_since end;
    new.notify_coop_since := case when old.notify_coop_notices = false and new.notify_coop_notices then now() else old.notify_coop_since end;
    new.notify_intern_since := case when old.notify_intern_notices = false and new.notify_intern_notices then now() else old.notify_intern_since end;
  end if;
  return new;
end $$;
revoke all on function public.notify_kind_since() from public, anon, authenticated;
drop trigger if exists notify_kind_since on public.user_preferences;
create trigger notify_kind_since before insert or update on public.user_preferences
  for each row execute function public.notify_kind_since();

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
  where case when ps.coop then coalesce(up.notify_coop_notices, true)
             when ps.external then coalesce(up.notify_intern_notices, true)
             else coalesce(up.notify_school_notices, true) end
    -- 다시 켠 시각 이전의 공지·수정은 보내지 않는다(밀린 알림 폭주 방지).
    and case when p.k = 'changed' then p.changed_at else p.first_seen end
        >= coalesce(case when ps.coop then up.notify_coop_since
                         when ps.external then up.notify_intern_since
                         else up.notify_school_since end, '-infinity'::timestamptz);

revoke all on public.notice_push_eligible from public, anon, authenticated, service_role;

commit;
