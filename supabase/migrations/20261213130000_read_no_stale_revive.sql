-- 오래된 웹 번들이 낡은 읽음 목록을 올려, 다른 기기에서 '읽지 않음'으로 돌린 공지를 다시 읽음으로 되돌리지 못하게 한다.
-- (저장 쪽은 20261213120000에서 같은 방식으로 막았다.)
--
-- 서버에는 '읽지 않음으로 돌림'의 증거가 이미 있다: read_at is null 이면서 read_rev is not null (set_notice_read가 버전을 매긴 행).
-- 읽은 적 없는 행(read_rev null)과 구별된다.
--  - set_notice_read_v2: 새 번들이 쓰는 이름. 20261212200000의 동작 그대로(새 번들은 관측 버전으로 직접 판단한다).
--  - set_notice_read: 옛 번들이 쓰는 이름. 같은 동작에 더해, 읽지 않음으로 돌린 행을 읽음으로 바꾸지 못한다.
-- 롤백: set_notice_read를 20261212200000의 정의로 되돌린다(v2는 남겨도 무해).

begin;

create or replace function public.set_notice_read_v2(p_notice_id text, p_read boolean)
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
    where current_state.read_rev is null
       or current_state.read_at is distinct from excluded.read_at;
end;
$$;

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
    where (current_state.read_rev is null
       or current_state.read_at is distinct from excluded.read_at)
      -- 옛 번들의 되살리기 방지: 읽지 않음으로 돌린 행(버전이 있고 read_at이 비어 있음)은 이 함수로 읽음으로 바꾸지 않는다.
      and not (excluded.read_at is not null and current_state.read_at is null and current_state.read_rev is not null);
end;
$$;

revoke all on function public.set_notice_read_v2(text, boolean) from public, anon;
grant execute on function public.set_notice_read_v2(text, boolean) to authenticated;
revoke all on function public.set_notice_read(text, boolean) from public, anon;
grant execute on function public.set_notice_read(text, boolean) to authenticated;

commit;
