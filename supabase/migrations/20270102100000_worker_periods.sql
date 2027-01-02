-- 수집을 1시간, OCR 보충을 30분마다 돌리게 바꾼 것(2027-01-02, 전송량 초과 뒤)에 관리자 화면의 기준을 맞춘다.
-- 두 함수의 나머지 내용은 그대로 두고 주기 숫자만 바꾼다. 이미 바뀌었으면 아무것도 하지 않고, 바꿀 글자가 없으면 멈춘다.
begin;
set local lock_timeout = '3s';
do $migration$
declare
  v_def text;
  v_new text;
begin
  v_def := pg_get_functiondef((select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'admin_ops_more'));
  if position($s$('crawl', 3600)$s$ in v_def) = 0 or position($s$('ocr', 1800)$s$ in v_def) = 0 then
    v_new := replace(replace(v_def, $s$('crawl', 1800)$s$, $s$('crawl', 3600)$s$), $s$('ocr', 600)$s$, $s$('ocr', 1800)$s$);
    if position($s$('crawl', 3600)$s$ in v_new) = 0 or position($s$('ocr', 1800)$s$ in v_new) = 0 then
      raise exception 'admin_ops_more: worker periods not found';
    end if;
    execute v_new;
  end if;

  -- 한 번도 수집된 적 없는 게시판은 구독 뒤 2시간까지(다음 정각 수집과 실행 시간) 기다린다.
  v_def := pg_get_functiondef((select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'admin_ops_status'));
  if position($s$u.created_at < now() - interval '2 hours'$s$ in v_def) = 0 then
    v_new := replace(v_def, $s$u.created_at < now() - interval '1 hour'$s$, $s$u.created_at < now() - interval '2 hours'$s$);
    if v_new = v_def then raise exception 'admin_ops_status: first collection grace not found'; end if;
    execute v_new;
  end if;
end
$migration$;

-- 읽기를 마친 그림은 일주일에 한 번만 다시 본다. 그사이 공지가 수정되면 그 공지의 그림은 다음 실행에서 바로 다시 본다.
-- 영구히 건너뛰기로 한 그림(먼 미래 시각)은 그대로 둔다.
create or replace function public.recheck_changed_notice_images() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.platform_notice_images set last_attempt_at = null
  where notice_id = new.id and status = 'ready' and last_attempt_at < now();
  return null;
end $$;
revoke all on function public.recheck_changed_notice_images() from public, anon, authenticated;
drop trigger if exists platform_notices_recheck_images on public.platform_notices;
create trigger platform_notices_recheck_images after update of changed_at on public.platform_notices
  for each row when (new.changed_at is distinct from old.changed_at)
  execute function public.recheck_changed_notice_images();
commit;
