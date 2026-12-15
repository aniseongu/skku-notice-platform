-- The notice states eight hours per day. Rebuild its stored hours without calling the model.
update public.user_notice_graduation_assessments a
set status = 'PENDING', ruleset_version = 'work-hours-evidence-refresh'
from public.platform_notices n
where n.id = a.notice_id
  and n.id = 'cse-notice/229787'
  and n.body ~ '1일[[:space:]]*8시간'
  and a.status = 'READY'
  and jsonb_typeof(a.facts) = 'object'
  and (a.facts->>'explicitly_stated_hours' = '8' or a.facts->>'daily_hours' is distinct from '8');
