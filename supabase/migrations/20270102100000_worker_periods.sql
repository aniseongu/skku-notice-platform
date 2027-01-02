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
  if position($s$('crawl', 3600)$s$ in v_def) = 0 then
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
commit;
