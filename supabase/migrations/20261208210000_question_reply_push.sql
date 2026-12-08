-- Reply notifications are private worker data; browser access is through preferences only.
begin;

-- Inherit the same table grants and own-user RLS as alert_all_new.
alter table public.user_preferences
  add column if not exists notify_question_replies boolean not null default true;

do $$
begin
  -- 처음 적용할 때만: 이미 달려 있던 답은 새 알림이 아니므로 처리 끝으로 채운다(적용 직후 과거 답 폭주 방지).
  if to_regclass('public.question_reply_push_history') is null then
    create table public.question_reply_push_history (
      subscription_id uuid not null,
      user_id uuid not null,
      answer_id uuid not null references public.qe_posts(id) on delete cascade,
      claim_token uuid not null,
      status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
      attempt_count integer not null default 1 check (attempt_count between 1 and 3),
      updated_at timestamptz not null default statement_timestamp(),
      primary key (subscription_id, answer_id),
      foreign key (subscription_id, user_id) references public.user_push_subscriptions(id, user_id) on delete cascade
    );
    insert into public.question_reply_push_history (subscription_id, user_id, answer_id, claim_token, status)
    select d.id, q.user_id, a.id, gen_random_uuid(), 'sent'
    from public.qe_posts a
    join public.qe_posts q on q.id = a.parent_id and q.question_notice_id = a.question_notice_id
    join public.user_push_subscriptions d on d.user_id = q.user_id
    where q.kind = 'question' and q.parent_id is null and a.kind = 'question' and a.user_id <> q.user_id
    on conflict do nothing;
  end if;
end $$;

create table if not exists public.question_reply_push_history (
  subscription_id uuid not null,
  user_id uuid not null,
  answer_id uuid not null references public.qe_posts(id) on delete cascade,
  claim_token uuid not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  attempt_count integer not null default 1 check (attempt_count between 1 and 3),
  updated_at timestamptz not null default statement_timestamp(),
  primary key (subscription_id, answer_id),
  foreign key (subscription_id, user_id) references public.user_push_subscriptions(id, user_id) on delete cascade
);
create index if not exists question_reply_push_history_claim_idx
  on public.question_reply_push_history(claim_token);
alter table public.question_reply_push_history enable row level security;
revoke all on public.question_reply_push_history from public, anon, authenticated, service_role;

-- One shared eligibility check for listing and claiming. No body or answer-author identity is returned.
create or replace function public.question_reply_push_ready(p_now timestamptz default statement_timestamp())
returns table (
  user_id uuid, subscription_id uuid, question_id uuid, answer_id uuid,
  notice_id text, title text, endpoint text, p256dh text, auth_secret text
) language sql stable security definer set search_path = '' as $$
  select q.user_id, d.id, q.id, a.id, n.id, n.title, d.endpoint, d.p256dh, d.auth_secret
  from public.qe_posts a
  join public.qe_posts q on q.id = a.parent_id and q.question_notice_id = a.question_notice_id
  join public.platform_notices n on n.id = q.question_notice_id
  -- Turning device notifications off deletes the subscription row, as with existing pushes.
  join public.user_push_subscriptions d on d.user_id = q.user_id
  left join public.user_preferences pref on pref.user_id = q.user_id
  left join public.question_reply_push_history h on h.subscription_id = d.id and h.answer_id = a.id
  where q.kind = 'question' and q.parent_id is null and q.deleted_at is null and q.hidden_at is null
    and a.kind = 'question' and a.user_id <> q.user_id
    and a.deleted_at is null and a.hidden_at is null
    and a.created_at >= p_now - interval '24 hours' and a.created_at <= p_now
    -- 이 기기를 등록하기 전에 달린 답은 새 알림이 아니다(기기를 새로 등록한 직후 과거 답 폭주 방지).
    and a.created_at >= d.created_at
    and public.qe_visible(a, q.user_id)
    and coalesce(pref.notify_question_replies, true)
    -- Quiet hours do not consume the answer; it is eligible after quiet hours, within the 24h window.
    and not public.push_quiet_now(pref.quiet_start, pref.quiet_end, p_now)
    and (h.answer_id is null or (h.status in ('pending', 'failed') and h.attempt_count < 3
      and h.updated_at < statement_timestamp() - interval '30 minutes'));
$$;

create or replace function public.list_question_reply_push_candidates(
  p_limit integer default 20, p_now timestamptz default statement_timestamp()
) returns table (user_id uuid, subscription_id uuid, question_id uuid, answer_count integer)
language sql stable security definer set search_path = '' as $$
  select r.user_id, r.subscription_id, r.question_id, count(*)::integer
  from public.question_reply_push_ready(p_now) r
  group by r.user_id, r.subscription_id, r.question_id
  order by r.question_id, r.subscription_id
  limit least(greatest(coalesce(p_limit, 20), 1), 100);
$$;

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
    'answer_count', count(*)::integer
  )
  from candidate c join claimed on claimed.answer_id = c.answer_id
  group by claimed.claim_token, c.user_id, c.subscription_id, c.question_id, c.notice_id, c.title,
           c.endpoint, c.p256dh, c.auth_secret;
$$;

-- A fresh token on each retry prevents a late worker from marking a newer attempt.
create or replace function public.mark_question_reply_push(p_claim_token uuid, p_status text)
returns void language sql volatile security definer set search_path = '' as $$
  update public.question_reply_push_history set status = p_status, updated_at = statement_timestamp()
  where claim_token = p_claim_token and status = 'pending' and p_status in ('sent', 'failed');
$$;

revoke all on function public.question_reply_push_ready(timestamptz),
  public.list_question_reply_push_candidates(integer, timestamptz),
  public.claim_question_reply_push(uuid, uuid, uuid, timestamptz),
  public.mark_question_reply_push(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.question_reply_push_ready(timestamptz),
  public.list_question_reply_push_candidates(integer, timestamptz),
  public.claim_question_reply_push(uuid, uuid, uuid, timestamptz),
  public.mark_question_reply_push(uuid, text) to service_role;

-- Fail the migration if privileges inherited from PUBLIC/default grants leave a browser entry point.
do $$
declare f regprocedure;
begin
  foreach f in array array[
    'public.question_reply_push_ready(timestamptz)'::regprocedure,
    'public.list_question_reply_push_candidates(integer,timestamptz)'::regprocedure,
    'public.claim_question_reply_push(uuid,uuid,uuid,timestamptz)'::regprocedure,
    'public.mark_question_reply_push(uuid,text)'::regprocedure
  ] loop
    if has_function_privilege('anon', f, 'EXECUTE')
       or has_function_privilege('authenticated', f, 'EXECUTE')
       or not has_function_privilege('service_role', f, 'EXECUTE') then
      raise exception 'question reply push function privileges are unsafe: %', f;
    end if;
  end loop;
end $$;

commit;
