-- AI 한도를 성균관대 공지에 먼저 쓴다(사용자 규칙, 2026-12-05): 학교 공지가 인턴 공고보다 우선이다. 멱등이다.
-- 인턴십 요건 대기열(새 요청·다시 확인)과 처리 순서를 학교 공지 먼저, 그 안에서 새 글부터로 바꾼다.
-- 한도로 AI 없이 끝난 결과를 다시 확인하는 갈래는 가장 오래된 판정부터 마감·기간 제한 없이 매시간 다시 넣어,
-- 최근 3일 AI 호출 685건 중 364건이 7일 넘은 공지에 쓰였다. 최근 7일 안의 마감 전 공지만 다시 확인한다.

CREATE OR REPLACE FUNCTION public.enqueue_graduation_assessments(p_limit integer DEFAULT 10)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  added integer := 0;
  requeued integer := 0;
begin
  with wanted as (
    select p.user_id, n.id as notice_id
    from public.user_profiles p
    join public.platform_notices n on n.first_seen > now() - interval '30 days'
    left join public.platform_sources s on s.id = n.source_id
    where p.onboarded_at is not null
      and public.is_graduation_candidate_notice(n.title, n.source_id, coalesce(s.external, false))
      and (n.deadline is null or n.deadline >= now())
      and (coalesce(s.external, false)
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
    order by coalesce(s.external, false), n.first_seen desc   -- 성균관대 공지 먼저, 그 안에서 새 글부터
    limit greatest(p_limit, 0)
  ), inserted as (
    insert into public.user_notice_graduation_assessments (user_id, notice_id, status)
    select user_id, notice_id, 'PENDING' from wanted
    on conflict do nothing
    returning 1
  )
  select count(*) into added from inserted;

  with stale as (
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    join public.user_profiles p on p.user_id = a.user_id
    join public.platform_notices sn on sn.id = a.notice_id
    left join public.platform_sources ss on ss.id = sn.source_id
    left join public.user_byok_keys k on k.user_id = a.user_id and k.disabled_at is null
    where a.status = 'READY'
      and (coalesce(ss.external, false)
           or exists (select 1 from public.user_source_subscriptions sub
                      where sub.source_id = sn.source_id and sub.user_id = a.user_id))
      and (
        a.assessed_at < p.updated_at
        -- 판정한 뒤에 그림 글자(OCR)가 새로 나왔으면 그 글자까지 보고 다시 판정한다
        or exists (select 1 from public.platform_notice_images i
                   join public.platform_ocr_cache c on c.content_sha256 = i.content_sha256 and c.engine_version = i.engine_version
                   where i.notice_id = a.notice_id and i.status = 'ready' and c.processed_at > a.assessed_at)
        -- 판정한 뒤에 이 사용자의 LLM 판정이 새로 생겼으면(소프트웨어 직무가 아니라는 이유 등) 그 이유까지 보고 다시 판정한다
        or exists (select 1 from public.user_notice_judgments j
                   where j.user_id = a.user_id and j.notice_id = a.notice_id and j.created_at > a.assessed_at)
        -- AI 없이 끝난 결과는 최근 7일 안의 마감 전 대표 공지만 다시 확인한다(오래된 공지·사본에 한도를 쓰지 않는다).
        -- 키는 그 사용자 본인 것만: Gemini 키 행이 있으면 그 한도를, Groq만 있으면 워커가 한도를 본다.
        or (a.ai_status in ('no_key', 'unavailable', 'limit')
            and a.assessed_at < now() - interval '1 hour'
            and ((k.user_id is not null and (k.used_on is distinct from current_date or k.used_today < 30))
                 or (k.user_id is null and public.active_ai_key_since(a.user_id) is not null))
            and sn.first_seen >= now() - interval '7 days'
            and (sn.deadline is null or sn.deadline >= now())
            and not public.dup_loser(a.notice_id, a.user_id))
      )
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
end $function$;

CREATE OR REPLACE FUNCTION public.list_graduation_requests(p_limit integer DEFAULT 5)
 RETURNS TABLE(user_id uuid, notice_id text, title text, body text, programs jsonb, admission_year smallint, university_3p_internship_selected boolean, input_hash text, judgment_verdict text, judgment_reason text)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select a.user_id, a.notice_id, n.title, t.text,
         coalesce(p.programs, '[]'::jsonb), p.admission_year, p.university_3p_internship_selected,
         md5(concat_ws('|', n.title, t.text, p.programs::text, p.admission_year, p.university_3p_internship_selected, j.verdict)),
         j.verdict, j.reason
  from public.user_notice_graduation_assessments a
  join public.platform_notices n on n.id = a.notice_id
  left join public.user_profiles p on p.user_id = a.user_id
  left join public.user_notice_judgments j on j.user_id = a.user_id and j.notice_id = a.notice_id
  cross join lateral (select left(concat_ws(E'\n', n.body, (
           select string_agg(c.extracted_text, E'\n')
           from (select image.content_sha256, image.engine_version from public.platform_notice_images image
                 where image.notice_id = n.id and image.status = 'ready' order by image.image_url limit 3) ready
           join public.platform_ocr_cache c on c.content_sha256 = ready.content_sha256 and c.engine_version = ready.engine_version
         )), 8000) as text) t
  left join public.platform_sources s on s.id = n.source_id
  where a.status = 'PENDING'
  order by coalesce(s.external, false), n.first_seen desc, a.requested_at   -- 성균관대 공지 먼저
  limit least(greatest(coalesce(p_limit, 5), 1), 60);
$function$;

revoke all on function public.enqueue_graduation_assessments(integer) from public, anon, authenticated;
grant execute on function public.enqueue_graduation_assessments(integer) to service_role;
revoke all on function public.list_graduation_requests(integer) from public, anon, authenticated;
grant execute on function public.list_graduation_requests(integer) to service_role;

-- 이미 쌓여 있는 외부 인턴 공고 그림은 뒤로(ocr_collection.discover가 새로 찾는 행과 같은 기준). 학교 그림은 그대로 0.
update public.platform_notice_images i set priority = 1
from public.platform_notices n join public.platform_sources s on s.id = n.source_id
where n.id = i.notice_id and s.external and i.priority <> 1;
