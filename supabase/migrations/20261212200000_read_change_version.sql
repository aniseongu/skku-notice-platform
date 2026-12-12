-- Per-notice server revision, independent of saved state and device clocks.
-- NULL means unknown (legacy row); do not backfill or change existing read_at.
alter table public.user_notice_states add column if not exists read_rev bigint;

create or replace function public.set_notice_read(p_notice_id text, p_read boolean)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if (select auth.uid()) is null or p_read is null then
    raise exception 'Authentication and read state are required' using errcode = '42501';
  end if;
  insert into public.user_notice_states as current_state (user_id, notice_id, read_at, read_rev)
  values ((select auth.uid()), p_notice_id, case when p_read then now() else null end, 1)
  on conflict (user_id, notice_id) do update
    set read_at = excluded.read_at,
        read_rev = coalesce(current_state.read_rev, 0) + 1,
        updated_at = now()
    -- Reading an edited notice refreshes read_at, as with the legacy RPC.
    -- Repeated unread is a no-op once its explicit intent has a version.
    where current_state.read_rev is null
       or current_state.read_at is distinct from excluded.read_at;
end;
$$;
revoke all on function public.set_notice_read(text, boolean) from public, anon;
grant execute on function public.set_notice_read(text, boolean) to authenticated;
