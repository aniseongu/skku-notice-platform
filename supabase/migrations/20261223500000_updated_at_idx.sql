-- 판정 워커의 호출 생략 검사(call_gate)가 10분마다 "가장 늦은 updated_at"을 읽는다.
-- updated_at만으로 된 색인이 없어 매번 표 전체(졸업요건 약 64MB)를 읽고 정렬해 공유 버퍼를 밀어냈다.
-- 운영에는 create index concurrently로 먼저 만들었다(같은 이름이라 여기서는 건너뛴다).
create index if not exists user_notice_graduation_updated_idx
  on public.user_notice_graduation_assessments (updated_at);
create index if not exists user_notice_judgments_updated_idx
  on public.user_notice_judgments (updated_at);
