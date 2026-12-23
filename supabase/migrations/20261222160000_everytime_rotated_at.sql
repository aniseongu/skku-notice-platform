-- 워커가 쿠키 교체(Set-Cookie)를 되저장할 때는 누가·언제 연결했는지(updated_at/updated_by)를 바꾸지 않고 rotated_at만 갱신한다.
begin;
set local lock_timeout = '3s';

alter table public.ops_secrets add column if not exists rotated_at timestamptz;

drop function if exists public.admin_everytime_status();
create function public.admin_everytime_status()
returns table (connected boolean, updated_at timestamptz, last_success_at timestamptz,
               last_failure_at timestamptz, last_failure_kind text, backoff_until timestamptz,
               rotated_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select
    exists (select 1 from public.ops_secrets where name = 'everytime'),
    (select s.updated_at from public.ops_secrets s where s.name = 'everytime'),
    (select c.last_success_at from public.club_collection_state c where c.key = 'everytime-club'),
    (select c.last_success_at from public.club_collection_state c where c.key = 'everytime-club-failure'),
    (select c.detail from public.club_collection_state c where c.key = 'everytime-club-failure'),
    (select b.last_success_at + interval '6 hours' from public.club_collection_state b
      where b.key = 'everytime-club-backoff' and b.last_success_at + interval '6 hours' > now()),
    (select s.rotated_at from public.ops_secrets s where s.name = 'everytime');
end $$;
revoke all on function public.admin_everytime_status() from public, anon;
grant execute on function public.admin_everytime_status() to authenticated, service_role;

commit;
