-- null = never configured; '{}' = explicitly use the default order (authoritative).
-- Preserve ALL existing arrays, including '{}': their historical intent is unknowable.
-- Existing versions stay null (unknown), rather than inventing a last-edit time.
alter table public.user_preferences
  alter column board_order drop not null,
  alter column board_order drop default,
  alter column saved_order drop not null,
  alter column saved_order drop default,
  add column if not exists board_order_updated_at timestamptz,
  add column if not exists saved_order_updated_at timestamptz;

-- Server-owned comparison tokens. Unrelated preference writes and no-op order
-- writes preserve them; even legacy direct upserts invalidate a stale RPC token.
create or replace function public.stamp_preference_order() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.board_order_updated_at := case when new.board_order is not null then clock_timestamp() end;
    new.saved_order_updated_at := case when new.saved_order is not null then clock_timestamp() end;
  else
    new.board_order_updated_at := case when new.board_order is distinct from old.board_order
      then greatest(clock_timestamp(), old.board_order_updated_at + interval '1 microsecond')
      else old.board_order_updated_at end;
    new.saved_order_updated_at := case when new.saved_order is distinct from old.saved_order
      then greatest(clock_timestamp(), old.saved_order_updated_at + interval '1 microsecond')
      else old.saved_order_updated_at end;
  end if;
  return new;
end $$;
revoke all on function public.stamp_preference_order() from public, anon, authenticated;
drop trigger if exists stamp_preference_order on public.user_preferences;
create trigger stamp_preference_order before insert or update on public.user_preferences
  for each row execute function public.stamp_preference_order();

-- New clients read each order AND its token, then compare-and-set through this RPC.
-- No client clock or user_id argument. Tokens must be sent without rounding.
-- A conflict returns the current server state; clients adopt it, never retry the
-- stale payload with the fresh token. Only a subsequent user edit creates a write.
-- Legacy upserts still work, but cannot reject stale legacy writes without tokens.
create or replace function public.sync_preference_order(
  p_kind text, p_order text[], p_expected_updated_at timestamptz
) returns table(applied boolean, order_value text[], order_updated_at timestamptz)
language plpgsql security invoker set search_path = '' as $$
declare
  v_user_id uuid := auth.uid();
  v_order text[];
  v_updated_at timestamptz;
begin
  if v_user_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('board', 'saved') then
    raise exception 'Invalid order kind' using errcode = '22023';
  end if;
  if p_order is null then
    raise exception 'Use an empty array to clear an order' using errcode = '22004';
  end if;

  insert into public.user_preferences(user_id) values (v_user_id)
    on conflict (user_id) do nothing;
  select case when p_kind = 'board' then pref.board_order else pref.saved_order end,
         case when p_kind = 'board' then pref.board_order_updated_at else pref.saved_order_updated_at end
    into v_order, v_updated_at
    from public.user_preferences pref where pref.user_id = v_user_id for update;
  if not found then
    raise exception 'Preferences changed concurrently; reload' using errcode = '40001';
  end if;

  if v_updated_at is distinct from p_expected_updated_at then
    return query select false, v_order, v_updated_at;
    return;
  end if;
  if v_order is distinct from p_order then
    if p_kind = 'board' then
      update public.user_preferences set board_order = p_order where user_id = v_user_id
        returning board_order, board_order_updated_at into v_order, v_updated_at;
    else
      update public.user_preferences set saved_order = p_order where user_id = v_user_id
        returning saved_order, saved_order_updated_at into v_order, v_updated_at;
    end if;
  end if;
  return query select true, v_order, v_updated_at;
end $$;
revoke all on function public.sync_preference_order(text, text[], timestamptz) from public, anon, authenticated;
grant execute on function public.sync_preference_order(text, text[], timestamptz) to authenticated;

-- Table grants, existing RLS policies and array-size constraints are unchanged.
