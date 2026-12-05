-- 서버 워커(service_role)의 API 호출 제한을 30초로 늘린다.
-- 이유: 알림 후보 조회(list_notice_push_candidates)가 7~8.3초로 authenticator 기본 8초에 걸려 57014로 간헐 실패(2026-12-05).
-- 앱 사용자(anon 3초·authenticated 8초)는 그대로 둔다. 근본 수정은 후보 조회를 빠르게 하는 별도 migration.
alter role service_role set statement_timeout = '30s';
notify pgrst, 'reload config';
