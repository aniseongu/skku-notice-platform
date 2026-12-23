begin;
set local lock_timeout = '3s';

-- 새 사용자는 가입할 때 club-campus(동아리·학회)를 알림 없이 구독한 상태로 시작한다.
-- (기존 사용자는 20261222100000이 이미 구독시켰다.) 이미 있으면 그대로 둔다.
create or replace function public.club_default_subscription() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.user_source_subscriptions (user_id, source_id, notifications_enabled)
  values (new.id, 'club-campus', false)
  on conflict do nothing;
  return new;
end $$;
revoke all on function public.club_default_subscription() from public, anon, authenticated;

drop trigger if exists club_default_subscription on auth.users;
create trigger club_default_subscription after insert on auth.users
  for each row execute function public.club_default_subscription();

commit;
