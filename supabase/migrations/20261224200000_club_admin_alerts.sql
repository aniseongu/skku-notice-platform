-- 새 모집 글이 올라오면 관리자 기기에 알린다(기기가 없거나 모두 실패하면 운영자 메일). 글당 한 번이고 적용 전 글은 보내지 않는다.
begin;

create table if not exists public.club_admin_alerts (
  notice_id text primary key references public.platform_notices(id) on delete cascade,
  -- pending은 앞으로 생길 승인 대기 글(비로그인)이 쓸 자리다.
  kind text not null check (kind in ('submitted', 'official', 'flagged', 'pending')),
  submitted_by uuid,
  created_at timestamptz not null default statement_timestamp(),
  mailed_at timestamptz
);
create index if not exists club_admin_alerts_created_idx on public.club_admin_alerts(created_at);

create table if not exists public.club_admin_push_history (
  subscription_id uuid not null,
  user_id uuid not null,
  notice_id text not null references public.club_admin_alerts(notice_id) on delete cascade,
  claim_token uuid not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  attempt_count integer not null default 1 check (attempt_count between 1 and 3),
  updated_at timestamptz not null default statement_timestamp(),
  primary key (subscription_id, notice_id),
  foreign key (subscription_id, user_id) references public.user_push_subscriptions(id, user_id) on delete cascade
);
create index if not exists club_admin_push_history_claim_idx on public.club_admin_push_history(claim_token);
create index if not exists club_admin_push_history_notice_idx on public.club_admin_push_history(notice_id);

alter table public.club_admin_alerts enable row level security;
alter table public.club_admin_push_history enable row level security;
revoke all on public.club_admin_alerts, public.club_admin_push_history from public, anon, authenticated, service_role;

-- 글이 새로 생길 때 한 줄만 적는다(다시 올려 합쳐진 글은 새 줄이 아니다).
create or replace function public.club_admin_alert_queue() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.club_admin_alerts (notice_id, kind, submitted_by)
  select new.notice_id,
         case when m.flagged is not null then 'flagged' when m.official then 'official' else 'submitted' end,
         new.submitted_by
    from public.notice_club_meta m where m.notice_id = new.notice_id
  on conflict (notice_id) do nothing;
  return new;
end $$;
drop trigger if exists club_admin_alert_queue on public.club_submissions;
create trigger club_admin_alert_queue after insert on public.club_submissions
  for each row execute function public.club_admin_alert_queue();

-- 워커가 실행마다 한 번 부른다. 보낼 기기별 묶음(pushes)과 메일로 알릴 글(mail)을 함께 돌려준다.
create or replace function public.claim_club_admin_alerts(p_now timestamptz default statement_timestamp()) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_pushes jsonb; v_mail jsonb;
begin
  delete from public.club_admin_alerts where created_at < p_now - interval '30 days';
  -- 평소(최근 24시간에 새 글 없음)는 여기서 끝난다.
  if not exists (select 1 from public.club_admin_alerts where created_at >= p_now - interval '24 hours') then
    return jsonb_build_object('pushes', '[]'::jsonb, 'mail', '[]'::jsonb);
  end if;

  with posts as (
    -- 작성자가 스스로 내린 글은 빼고, 표시 검사에 걸려 숨은 글은 넣는다.
    select q.notice_id, q.submitted_by, case when m.flagged is not null then '동아리' else coalesce(c.name, s.club_name, '동아리') end as name, n.category,
           m.flagged is not null as flagged, q.created_at
      from public.club_admin_alerts q
      join public.platform_notices n on n.id = q.notice_id
      join public.notice_club_meta m on m.notice_id = q.notice_id
      join public.club_submissions s on s.notice_id = q.notice_id
      left join public.clubs c on c.id = m.club_id
     where q.created_at >= p_now - interval '24 hours' and q.created_at <= p_now and q.mailed_at is null
       and (s.hidden_at is null or m.flagged is not null)
  ), due as (
    select d.id as subscription_id, d.user_id, d.endpoint, d.p256dh, d.auth_secret, p.notice_id
      from posts p
      join public.admin_users a on a.user_id is distinct from p.submitted_by
      join public.user_push_subscriptions d on d.user_id = a.user_id
      left join public.user_preferences pref on pref.user_id = a.user_id
      left join public.club_admin_push_history h on h.subscription_id = d.id and h.notice_id = p.notice_id
     where not public.push_quiet_now(pref.quiet_start, pref.quiet_end, p_now)
       and (h.notice_id is null or (h.status in ('pending', 'failed') and h.attempt_count < 3
            and h.updated_at < statement_timestamp() - interval '30 minutes'))
  ), token as materialized (
    select t.subscription_id, gen_random_uuid() as claim_token from (select distinct subscription_id from due) t
  ), claimed as (
    insert into public.club_admin_push_history as h (subscription_id, user_id, notice_id, claim_token)
    select due.subscription_id, due.user_id, due.notice_id, token.claim_token from due join token using (subscription_id)
    on conflict (subscription_id, notice_id) do update
      set status = 'pending', attempt_count = h.attempt_count + 1, claim_token = excluded.claim_token, updated_at = statement_timestamp()
      where h.status in ('pending', 'failed') and h.attempt_count < 3 and h.updated_at < statement_timestamp() - interval '30 minutes'
    returning h.subscription_id, h.notice_id, h.claim_token
  ), grouped as (
    select c.claim_token, due.subscription_id, due.user_id, due.endpoint, due.p256dh, due.auth_secret,
           jsonb_agg(jsonb_build_object('notice_id', p.notice_id, 'name', p.name, 'category', p.category, 'flagged', p.flagged)
                     order by p.created_at, p.notice_id) as posts
      from claimed c
      join due on due.subscription_id = c.subscription_id and due.notice_id = c.notice_id
      join posts p on p.notice_id = c.notice_id
     group by c.claim_token, due.subscription_id, due.user_id, due.endpoint, due.p256dh, due.auth_secret
  )
  select coalesce(jsonb_agg(to_jsonb(grouped)), '[]'::jsonb) into v_pushes from grouped;

  -- 메일: 받을 관리자는 있는데 어느 기기에도 못 보냈고, 남은 기기가 없거나 모두 한 번은 실패한 글.
  select coalesce(jsonb_agg(jsonb_build_object('notice_id', q.notice_id, 'name', case when m.flagged is not null then '동아리' else coalesce(c.name, s.club_name, '동아리') end,
           'category', n.category, 'flagged', m.flagged is not null) order by q.created_at, q.notice_id), '[]'::jsonb) into v_mail
    from public.club_admin_alerts q
    join public.platform_notices n on n.id = q.notice_id
    join public.notice_club_meta m on m.notice_id = q.notice_id
    join public.club_submissions s on s.notice_id = q.notice_id
    left join public.clubs c on c.id = m.club_id
   where q.created_at >= p_now - interval '24 hours' and q.created_at <= p_now and q.mailed_at is null
     and (s.hidden_at is null or m.flagged is not null)
     and exists (select 1 from public.admin_users a where a.user_id is distinct from q.submitted_by)
     and not exists (select 1 from public.club_admin_push_history h where h.notice_id = q.notice_id and h.status = 'sent')
     and not exists (
       select 1 from public.admin_users a
         join public.user_push_subscriptions d on d.user_id = a.user_id
         left join public.club_admin_push_history h on h.subscription_id = d.id and h.notice_id = q.notice_id
        where a.user_id is distinct from q.submitted_by and h.status is distinct from 'failed');

  return jsonb_build_object('pushes', v_pushes, 'mail', v_mail);
end $$;

create or replace function public.mark_club_admin_push(p_claim_token uuid, p_status text) returns void
language sql security definer set search_path = '' as $$
  update public.club_admin_push_history set status = p_status, updated_at = statement_timestamp()
   where claim_token = p_claim_token and status = 'pending' and p_status in ('sent', 'failed');
$$;

create or replace function public.mark_club_admin_mail(p_notice_ids text[]) returns void
language sql security definer set search_path = '' as $$
  update public.club_admin_alerts set mailed_at = statement_timestamp() where notice_id = any(p_notice_ids) and mailed_at is null;
$$;

revoke all on function public.club_admin_alert_queue() from public, anon, authenticated;
revoke all on function public.claim_club_admin_alerts(timestamptz), public.mark_club_admin_push(uuid, text), public.mark_club_admin_mail(text[])
  from public, anon, authenticated;
grant execute on function public.claim_club_admin_alerts(timestamptz), public.mark_club_admin_push(uuid, text), public.mark_club_admin_mail(text[])
  to service_role;

-- 관리자 › 신고 탭의 "새 모집 글": 최근 7일에 올라온 글. 숨김 게시판의 글은 여기서만 내용을 볼 수 있다.
create or replace function public.admin_list_new_club_posts()
returns table (notice_id text, title text, club_name text, category text, body text, flagged boolean, hidden boolean, official boolean, created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select q.notice_id, n.title, coalesce(c.name, s.club_name), n.category, left(n.body, 600), m.flagged is not null,
         n.source_id = 'club-flagged', m.official, q.created_at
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
