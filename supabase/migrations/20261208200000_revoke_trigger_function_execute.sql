-- 트리거 함수는 트리거로만 실행된다. anon·authenticated가 직접 실행할 수 있을 이유가 없으므로 권한을 거둔다.
-- (트리거 실행 권한은 CREATE TRIGGER 때만 확인되므로 기존 트리거 동작에는 영향이 없다.)
-- rls_auto_enable은 Supabase 운영 DB에만 있는 함수라, 있을 때만 거둔다(로컬 시험 DB에는 없다).
begin;
do $$
declare fn text;
begin
  foreach fn in array array[
    'public.set_notice_dup_key()',
    'public.invalidate_changed_notice_ai()',
    'public.skip_deleted_notice()',
    'public.rls_auto_enable()'
  ] loop
    if to_regprocedure(fn) is not null then
      execute format('revoke execute on function %s from public, anon, authenticated', fn);
    end if;
  end loop;
end $$;
commit;
