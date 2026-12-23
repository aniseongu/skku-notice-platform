-- 졸업요건 판정 표 줄이기: 학과 "해당 없음" 행을 워커의 새 저장 형식(grad_intern_service.compact)으로 다시 쓴다.
-- 화면과 워커가 쓰는 값은 그대로라 updated_at을 올리지 않는다(올리면 웹이 다시 받아 egress를 쓴다).
-- 트리거 끄기는 표 소유자(postgres)로 되고, 커밋까지 이 표의 쓰기가 기다린다(읽기는 된다). 다시 실행하면 0행이다.
-- 디스크 회수(VACUUM FULL 등)는 여기서 하지 않는다.
begin;
set local lock_timeout = '3s';

create function pg_temp.slim_track(t jsonb) returns jsonb language sql immutable as $$
  select case
    when jsonb_typeof(t) is distinct from 'object' then t
    when t->>'status' = 'NOT_APPLICABLE' then jsonb_build_object('status', t->'status', 'label', t->'label')
    else t - 'sources' - 'rule_version'
  end
$$;

create function pg_temp.slim_facts(f jsonb) returns jsonb language sql immutable as $$
  select case
    when jsonb_typeof(f) is distinct from 'object' then f
    when jsonb_typeof(f->'evidence') is distinct from 'array' then jsonb_strip_nulls(f)
    else jsonb_set(jsonb_strip_nulls(f), '{evidence}', coalesce(
      (select jsonb_agg(e order by i) from jsonb_array_elements(f->'evidence') with ordinality x(e, i)
        where e->>'field' = 'tasks'), '[]'::jsonb))
  end
$$;

alter table public.user_notice_graduation_assessments disable trigger user_notice_graduation_assessments_touch;

update public.user_notice_graduation_assessments
set department = pg_temp.slim_track(department),
    university_3p = pg_temp.slim_track(university_3p),
    facts = pg_temp.slim_facts(facts)
where department->>'status' = 'NOT_APPLICABLE'
  and (department is distinct from pg_temp.slim_track(department)
    or university_3p is distinct from pg_temp.slim_track(university_3p)
    or facts is distinct from pg_temp.slim_facts(facts));

alter table public.user_notice_graduation_assessments enable trigger user_notice_graduation_assessments_touch;

drop function pg_temp.slim_track(jsonb);
drop function pg_temp.slim_facts(jsonb);
commit;
