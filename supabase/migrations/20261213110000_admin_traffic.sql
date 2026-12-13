-- 관리자 화면 "방문·검색": 서버 워커가 Cloudflare Web Analytics(시간별 방문)와 Google Search Console(일별 클릭·노출, 상위 검색어)을
-- 주기적으로 가져와 한 줄씩 덮어쓴다. 비밀은 서버 환경 파일에만 두고, 이 표에는 집계 숫자와 공개 검색어만 들어간다.
begin;

create table if not exists public.admin_traffic (
  key text primary key check (key in ('web_hourly', 'search_daily', 'search_queries')),
  data jsonb not null,
  fetched_at timestamptz not null default now()
);
alter table public.admin_traffic enable row level security;
revoke all on public.admin_traffic from public, anon, authenticated;
grant all on public.admin_traffic to service_role;

create or replace function public.admin_record_traffic(p_key text, p_data jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_key not in ('web_hourly', 'search_daily', 'search_queries') or p_data is null
     or jsonb_typeof(p_data) <> 'object' or length(p_data::text) > 100000 then
    raise exception 'invalid_traffic' using errcode = '22023';
  end if;
  insert into public.admin_traffic(key, data, fetched_at) values (p_key, p_data, now())
    on conflict (key) do update set data = excluded.data, fetched_at = excluded.fetched_at;
end $$;
revoke all on function public.admin_record_traffic(text, jsonb) from public, anon, authenticated;
grant execute on function public.admin_record_traffic(text, jsonb) to service_role;

create or replace function public.admin_traffic() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return coalesce((select jsonb_object_agg(t.key, jsonb_build_object('data', t.data, 'fetched_at', t.fetched_at))
                   from public.admin_traffic t), '{}'::jsonb);
end $$;
revoke all on function public.admin_traffic() from public, anon;
grant execute on function public.admin_traffic() to authenticated;

commit;
