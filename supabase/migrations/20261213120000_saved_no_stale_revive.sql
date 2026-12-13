-- 오래된 웹 번들(휴대폰에 설치된 앱의 옛 코드)이 낡은 로컬 저장 목록을 올려 이미 해제한 저장을 되살리지 못하게 한다.
--
-- 원인(2026-12-13): 옛 번들은 열 때 자기 저장 목록 중 서버에 저장으로 없는 것을 set_notice_saved(true)로 올린다.
-- 다른 기기에서 해제한 공지는 서버에 is_saved=false 행으로 남아 있지만, 읽기만 한 행도 is_saved=false라서
-- 서버는 "해제했다"와 "저장한 적 없다"를 구별하지 못했다.
--
-- 해법: 해제할 때만 saved_removed_at을 적는다(해제 의도 표지).
--  - set_notice_saved_v2: 새 번들이 쓰는 이름. 기존 동작 그대로이고 저장하면 표지를 지운다(새 번들은 자체 삭제 표지 로직이 있다).
--  - set_notice_saved: 옛 번들이 쓰는 이름. 해제 표지가 있는 공지를 다시 저장으로 바꾸지 못한다.
-- 표지는 이 migration 적용 뒤에 해제한 공지부터 생긴다(이전 해제는 읽기만 한 행과 구별할 수 없어 소급하지 않는다).
-- 롤백: 아래 두 함수를 20261107051000의 정의로 되돌리고 열을 지운다(열은 비어 있어도 무해하다).

begin;

alter table public.user_notice_states add column if not exists saved_removed_at timestamptz;

create or replace function public.set_notice_saved_v2(p_notice_id text, p_saved boolean)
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
        end;
end;
$$;

create or replace function public.set_notice_saved(p_notice_id text, p_saved boolean)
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
          when excluded.is_saved then public.user_notice_states.saved_removed_at
          when public.user_notice_states.is_saved then now()
          else coalesce(public.user_notice_states.saved_removed_at, now())
        end
    -- 옛 번들의 되살리기 방지: 해제 표지가 있는 행은 이 함수로 다시 저장으로 바꾸지 않는다(해제·읽기 전용 행은 그대로 가능).
    where not (excluded.is_saved and public.user_notice_states.saved_removed_at is not null);
end;
$$;

revoke all on function public.set_notice_saved_v2(text, boolean) from public, anon;
grant execute on function public.set_notice_saved_v2(text, boolean) to authenticated;
revoke all on function public.set_notice_saved(text, boolean) from public, anon;
grant execute on function public.set_notice_saved(text, boolean) to authenticated;

commit;
