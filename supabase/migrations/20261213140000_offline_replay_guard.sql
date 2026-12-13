-- 오래 오프라인이던 PWA가 큐에 쌓아 둔 낡은 변경을 재생해, 그 사이 다른 기기에서 한 더 새로운 변경을 덮지 못하게 한다.
-- 20261213120000·130000의 v2 함수를 교체한다(아직 비교 인자가 없는 v2를 쓰는 클라이언트는 인자를 생략하면 지금과 같게 동작한다).
--  - set_notice_saved_v2(p_intent_at): 저장하려는 의도를 낸 시각. 서버의 해제 시각(saved_removed_at)이 그보다 1분 넘게 뒤면 적용하지 않는다(기기 시계 오차 여유).
--  - set_notice_read_v2(p_expected_rev): 기기가 마지막으로 본 서버 읽음 버전. 서버 버전이 더 크면(그 뒤에 다른 곳에서 바뀜) 적용하지 않는다.
--    적용했으면 새 read_rev를, 적용하지 않았으면 null을 돌려준다(클라이언트는 null이면 관측 버전을 올리지 않아 다음에 서버 상태를 받는다).
-- 롤백: 두 함수를 20261213120000·130000의 정의로 되돌린다.

begin;

drop function if exists public.set_notice_saved_v2(text, boolean);
create or replace function public.set_notice_saved_v2(p_notice_id text, p_saved boolean, p_intent_at timestamptz default null)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if (select auth.uid()) is null or p_saved is null then
    raise exception 'Authentication and saved state are required' using errcode = '42501';
  end if;
  insert into public.user_notice_states (user_id, notice_id, is_saved, saved_removed_at)
  values ((select auth.uid()), p_notice_id, p_saved, case when p_saved then null else now() end)
  on conflict (user_id, notice_id) do update
    set is_saved = excluded.is_saved,
        updated_at = now(),
        saved_removed_at = case
          when excluded.is_saved then null
          when public.user_notice_states.is_saved then now()
          else coalesce(public.user_notice_states.saved_removed_at, now())
        end
    -- 오프라인 재생 방지: 낡은 저장 의도가 그 뒤의 해제를 덮지 않는다.
    where not (excluded.is_saved and p_intent_at is not null
               and public.user_notice_states.saved_removed_at is not null
               and p_intent_at < public.user_notice_states.saved_removed_at - interval '1 minute');
end;
$$;

drop function if exists public.set_notice_read_v2(text, boolean);
create or replace function public.set_notice_read_v2(p_notice_id text, p_read boolean, p_expected_rev bigint default null)
returns bigint language plpgsql security invoker set search_path = '' as $$
declare
  v_rev bigint;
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
    where (current_state.read_rev is null
           or current_state.read_at is distinct from excluded.read_at)
      -- 오프라인 재생 방지: 기기가 본 뒤에 서버 버전이 올라갔으면(다른 곳에서 바뀜) 낡은 변경을 적용하지 않는다.
      and (p_expected_rev is null or current_state.read_rev is null or current_state.read_rev <= p_expected_rev)
  returning current_state.read_rev into v_rev;
  return v_rev;
end;
$$;

revoke all on function public.set_notice_saved_v2(text, boolean, timestamptz) from public, anon;
grant execute on function public.set_notice_saved_v2(text, boolean, timestamptz) to authenticated;
revoke all on function public.set_notice_read_v2(text, boolean, bigint) from public, anon;
grant execute on function public.set_notice_read_v2(text, boolean, bigint) to authenticated;

commit;
