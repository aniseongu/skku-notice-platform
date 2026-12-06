-- 운영 시험 때는 begin/commit 줄을 빼고 감쌀 것.
begin;

alter table public.platform_notices
  add column if not exists recheck_failed_at timestamptz,
  add column if not exists recheck_5xx_since timestamptz,
  add column if not exists recheck_5xx_count integer not null default 0,
  add column if not exists source_gone_at timestamptz;

-- 목록에서 본문을 다시 얻는 경우도 실패 이력을 지운다. 404 제외는 영구적이다.
create or replace function public.clear_notice_recheck_failures() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.recheck_failed_at := null;
  new.recheck_5xx_since := null;
  new.recheck_5xx_count := 0;
  if old.recheck_5xx_count > 0 then
    new.source_gone_at := null;
  end if;
  return new;
end $$;
revoke all on function public.clear_notice_recheck_failures() from public, anon, authenticated;

create or replace trigger clear_notice_recheck_failures
before update of fetched_at on public.platform_notices
for each row when (
  new.fetched_at is not null and new.fetched_at is distinct from old.fetched_at and old.recheck_failed_at is not null
)
execute function public.clear_notice_recheck_failures();

commit;
