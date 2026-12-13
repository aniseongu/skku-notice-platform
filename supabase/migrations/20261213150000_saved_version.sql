-- Server revisions for saves: NULL denotes an unknown legacy row; do not backfill.
-- Rollback: stop versioned saved clients first, drop set_notice_saved_v2(text,boolean,timestamptz,bigint),
-- restore only set_notice_saved_v2 from 20261213140000 and set_notice_saved from 20261213120000,
-- including their authenticated-only grants (do not rerun the entire migrations).
-- Keep saved_rev and its data for a forward fix. Before restarting legacy clients, clear
-- each account's localKeyFor(userId, 'saved-versions'); retain saved-queue (unsent intent).
-- Dropping saved_rev is optional only after all versioned clients have stopped.

begin;

alter table public.user_notice_states add column if not exists saved_rev bigint;

drop function if exists public.set_notice_saved_v2(text, boolean, timestamptz);
create or replace function public.set_notice_saved_v2(
  p_notice_id text, p_saved boolean, p_intent_at timestamptz default null, p_expected_rev bigint default null
)
returns bigint language plpgsql security invoker set search_path = '' as $$
declare
  v_rev bigint;
begin
  if (select auth.uid()) is null or p_saved is null then
    raise exception 'Authentication and saved state are required' using errcode = '42501';
  end if;
  insert into public.user_notice_states as cs (user_id, notice_id, is_saved, saved_removed_at, saved_rev)
  values ((select auth.uid()), p_notice_id, p_saved, case when p_saved then null else now() end, 1)
  on conflict (user_id, notice_id) do update
    set is_saved = excluded.is_saved,
        updated_at = now(),
        saved_removed_at = case
          when excluded.is_saved then null
          when cs.is_saved then now()
          else coalesce(cs.saved_removed_at, now())
        end,
        saved_rev = case when cs.is_saved is distinct from excluded.is_saved
          then coalesce(cs.saved_rev, 0) + 1 else coalesce(cs.saved_rev, 1) end
    where case when p_expected_rev is not null
      then cs.saved_rev is null or cs.saved_rev <= p_expected_rev
      else not (excluded.is_saved and p_intent_at is not null
        and cs.saved_removed_at is not null
        and p_intent_at < cs.saved_removed_at - interval '1 minute')
      end
  returning cs.saved_rev into v_rev;
  return v_rev;
end;
$$;

create or replace function public.set_notice_saved(p_notice_id text, p_saved boolean)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if (select auth.uid()) is null or p_saved is null then
    raise exception 'Authentication and saved state are required' using errcode = '42501';
  end if;
  insert into public.user_notice_states as cs (user_id, notice_id, is_saved, saved_removed_at, saved_rev)
  values ((select auth.uid()), p_notice_id, p_saved, case when p_saved then null else now() end, 1)
  on conflict (user_id, notice_id) do update
    set is_saved = excluded.is_saved,
        updated_at = now(),
        saved_rev = case when cs.is_saved is distinct from excluded.is_saved
          then coalesce(cs.saved_rev, 0) + 1 else coalesce(cs.saved_rev, 1) end,
        saved_removed_at = case
          when excluded.is_saved then cs.saved_removed_at
          when cs.is_saved then now()
          else coalesce(cs.saved_removed_at, now())
        end
    -- 옛 번들의 되살리기 방지: 해제 표지가 있는 행은 이 함수로 다시 저장으로 바꾸지 않는다(해제·읽기 전용 행은 그대로 가능).
    where not (excluded.is_saved and cs.saved_removed_at is not null);
end;
$$;

revoke all on function public.set_notice_saved_v2(text, boolean, timestamptz, bigint) from public, anon;
grant execute on function public.set_notice_saved_v2(text, boolean, timestamptz, bigint) to authenticated;
revoke all on function public.set_notice_saved(text, boolean) from public, anon;
grant execute on function public.set_notice_saved(text, boolean) to authenticated;

commit;
