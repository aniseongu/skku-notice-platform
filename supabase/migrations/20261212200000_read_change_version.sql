-- Rollback: keep read_rev and its data; restore only set_notice_read(text, boolean)
-- from 20261107051000_notice_state_operations.sql using CREATE OR REPLACE FUNCTION,
-- retaining SECURITY INVOKER, search_path and its authenticated-only grants.
-- Do not rerun that entire migration (it also creates set_notice_saved).
-- Legacy writes stop advancing read_rev, so version propagation resumes only after
-- this function is reapplied. Prefer a forward fix; old web bundles can revive unread.
-- If read_rev must be dropped, first stop versioned clients and clear every account's
-- localKeyFor(userId, 'read-versions') in every browser, then reload into legacy mode.
-- Otherwise leftover observations can mask remote reads in the fallback merge.
-- Retain read-notices, read-queue and saved-queue; they contain local state/unsent intent.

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
