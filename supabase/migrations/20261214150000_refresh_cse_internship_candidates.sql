-- Rerun the department rule on stored facts for the changed source policy.
-- Keep the prior facts, model, judgment and 3P result until the worker processes the row.
update public.user_notice_graduation_assessments a
set status = 'PENDING', ruleset_version = 'cse-board-candidate-refresh'
from public.platform_notices n
where n.id = a.notice_id
  and n.source_id = 'cse-notice'
  and public.is_graduation_candidate_notice(n.title, n.source_id, false)
  and n.title !~* '설문|조사|\msurvey\M'
  and (n.title ~* '모집|채용|선발|\mrecruit(ment|ing)?\M|\mhiring\M'
       or n.body ~* '인턴(십)?(을|를)?[[:space:]]*모집|모집[[:space:]]*(직무|분야|인원)|지원[[:space:]]*방법|\mhow to apply\M')
  and a.status = 'READY'
  and a.department->>'status' in ('NEEDS_REVIEW', 'CONDITIONAL')
  and jsonb_typeof(a.facts) = 'object';
