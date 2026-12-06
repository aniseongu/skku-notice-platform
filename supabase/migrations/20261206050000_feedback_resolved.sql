-- 운영 시험 때는 begin/commit 줄을 빼고 감쌀 것.
begin;

alter table public.user_feedback add column if not exists resolved_at timestamptz;

create or replace function public.admin_set_feedback_resolved(p_id uuid, p_resolved boolean)
returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare result timestamptz;
begin
  perform public.admin_require();

  if p_resolved is null then
    raise exception 'feedback_resolved_required' using errcode = '22004';
  end if;

  update public.user_feedback f
  set resolved_at = case when p_resolved then coalesce(f.resolved_at, now()) else null end
  where f.id = p_id
  returning f.resolved_at into result;

  if not found then
    raise exception 'feedback_not_found' using errcode = 'P0002';
  end if;
  return result;
end $$;
revoke all on function public.admin_set_feedback_resolved(uuid, boolean) from public, anon, service_role;
grant execute on function public.admin_set_feedback_resolved(uuid, boolean) to authenticated;

-- 반환 열을 추가하려면 함수를 다시 만들어야 한다.
drop function if exists public.admin_list_feedback();
create function public.admin_list_feedback()
returns table (id uuid, kind text, body text, reply_email text, created_at timestamptz, user_email text, resolved_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select f.id, f.kind, left(f.body, 2000), f.reply_email, f.created_at, u.email::text, f.resolved_at
  from public.user_feedback f
  left join auth.users u on u.id = f.user_id
  order by f.created_at desc
  limit 200;
end $$;
revoke all on function public.admin_list_feedback() from public, anon;
grant execute on function public.admin_list_feedback() to authenticated;

create or replace function public.admin_overview() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  perform public.admin_require();
  with active as (select a.user_id, a.last_active_at as at from public.admin_activity() a)
  select jsonb_build_object(
    'users_total', (select count(*) from auth.users u where u.deleted_at is null),
    'users_new_7d', (select count(*) from auth.users u where u.deleted_at is null and u.created_at > now() - interval '7 days'),
    'active_1d', (select count(*) from active where at > now() - interval '1 day'),
    'active_7d', (select count(*) from active where at > now() - interval '7 days'),
    'active_30d', (select count(*) from active where at > now() - interval '30 days'),
    'onboarded', (select count(*) from public.user_profiles p where p.onboarded_at is not null),
    'push_users', (select count(distinct d.user_id) from public.user_push_subscriptions d),
    'push_devices', (select count(*) from public.user_push_subscriptions),
    'ai_key_users', (select count(distinct k.user_id) from public.admin_active_keys() k),
    'reported_posts', (
      (select count(distinct r.post_id) from public.qe_reports r
         join public.qe_posts p on p.id = r.post_id where p.deleted_at is null and p.hidden_at is null)
      + (select count(distinct r.post_id) from public.team_reports r
         join public.team_posts p on p.id = r.post_id where p.deleted_at is null and p.hidden_at is null)),
    'board_requests_open', (select count(*) from public.shared_board_requests b where b.status in ('pending', 'review')),
    'feedback_open', (select count(*) from public.user_feedback f where f.resolved_at is null),
    'feedback_7d', (select count(*) from public.user_feedback f
                    where f.resolved_at is null and f.created_at > now() - interval '7 days')
  ) into result;
  return result;
end $$;
revoke all on function public.admin_overview() from public, anon;
grant execute on function public.admin_overview() to authenticated;

create or replace function public.my_feedback(p_limit integer default 20)
returns table (id uuid, kind text, body text, created_at timestamptz, resolved_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select f.id, f.kind, f.body, f.created_at, f.resolved_at
  from public.user_feedback f
  where f.user_id = (select auth.uid())
  order by f.created_at desc, f.id desc
  limit least(greatest(coalesce(p_limit, 20), 1), 50)
$$;
revoke all on function public.my_feedback(integer) from public, anon, service_role;
grant execute on function public.my_feedback(integer) to authenticated;

commit;
