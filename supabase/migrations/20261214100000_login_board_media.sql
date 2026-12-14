-- 학교 로그인 미디어는 서비스 워커만 쓰고 앱 로그인 사용자가 읽는다.
insert into storage.buckets (id, name, public, file_size_limit)
values ('login-board-media', 'login-board-media', false, 10485760)
on conflict (id) do update set public = false, file_size_limit = 10485760;

drop policy if exists login_board_media_read on storage.objects;
create policy login_board_media_read on storage.objects for select to authenticated
using (bucket_id = 'login-board-media');

create table if not exists public.platform_notice_media (
  notice_id text not null,
  source_url text not null,
  storage_path text not null,
  kind text not null check (kind in ('image', 'file')),
  file_name text not null,
  mime text not null,
  size_bytes int not null check (size_bytes between 1 and 10485760),
  created_at timestamptz not null default now(),
  primary key (notice_id, source_url)
);
alter table public.platform_notice_media enable row level security;
revoke all on public.platform_notice_media from public, anon, authenticated;
grant select on public.platform_notice_media to authenticated;
grant all on public.platform_notice_media to service_role;
drop policy if exists login_board_media_read on public.platform_notice_media;
create policy login_board_media_read on public.platform_notice_media
for select to authenticated using (true);
