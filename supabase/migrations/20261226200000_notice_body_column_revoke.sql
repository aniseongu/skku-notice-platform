-- 외부 공고 본문 비공개 2단계(배포 순서 3번): 새 웹이 나가고 옛 번들이 줄어든 뒤에 적용한다.
-- 적용 전까지 로그인 사용자는 표를 직접 읽어 비공개 공고의 본문을 받을 수 있다.
-- 적용 뒤 platform_notices에 더하는 열은 authenticated에게 따로 grant해야 읽힌다.
begin;
set local lock_timeout = '3s';

revoke select on public.platform_notices from authenticated;
grant select (id, source_id, article_no, title, category, url, posted_on, pinned, deadline, first_seen, fetched_at,
              changed_at, change_kind, previous_title, dup_key, dup_text_key, expires_at, recheck_failed_at,
              recheck_404_since, recheck_5xx_since, recheck_5xx_count, source_gone_at, is_english, updated_at,
              body_purged_at)
  on public.platform_notices to authenticated;

notify pgrst, 'reload schema';
commit;
