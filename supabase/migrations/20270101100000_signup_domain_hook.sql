-- 신규 가입은 성균관대학교 Google 계정(@g.skku.edu)으로 제한한다.
-- 켜려면 관리 API에서 hook_before_user_created_uri를
-- pg-functions://postgres/public/hook_signup_domain으로, hook_before_user_created_enabled를 true로 설정한다.
-- 끄려면 hook_before_user_created_enabled를 false로 설정한다.
create or replace function public.hook_signup_domain(event jsonb)
returns jsonb
language sql
immutable
set search_path = pg_catalog
as $$
  select case
    when event->'user'->'app_metadata'->>'provider' = 'google'
      and lower((event->'user'->>'email') collate "C") ~ '^[^@[:space:]]+@g[.]skku[.]edu$'
    then '{}'::jsonb
    else '{"error":{"http_code":403,"message":"signup_domain_not_allowed"}}'::jsonb
  end;
$$;

revoke execute on function public.hook_signup_domain(jsonb) from public, anon, authenticated, service_role;
grant usage on schema public to supabase_auth_admin;
grant execute on function public.hook_signup_domain(jsonb) to supabase_auth_admin;
