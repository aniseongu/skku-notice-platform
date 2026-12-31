// 운영 규모(2026-12-23 집계)의 PGlite 자료. 20261223100000 이전 migration만 적용한 상태를 만든다.
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

export const migration = '20261223100000_db_cost_cut.sql';
export const migrationsDir = new URL('../../supabase/migrations/', import.meta.url);

export const uid = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

export async function buildFixture() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls; create role supabase_auth_admin;
    create role unprivileged;
    create schema auth; create schema extensions;
    create table auth.users(id uuid primary key);
    create schema storage;
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint);
    create table storage.objects(bucket_id text, name text, version text);
    alter table storage.objects enable row level security;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
  `);
  for (const file of (await readdir(migrationsDir)).filter((n) => n.endsWith('.sql') && n < migration).sort()) {
    await db.exec(await readFile(new URL(file, migrationsDir), 'utf8'));
  }
  const U = "('00000000-0000-0000-0000-' || lpad(u::text, 12, '0'))::uuid";
  await db.exec(`
    insert into auth.users select ${U} from generate_series(1,49) u;
    insert into public.platform_sources(id,name,url,external)
      select 's' || s, '게시판 ' || s, 'https://www.skku.edu/b' || s, s > 78 from generate_series(1,88) s;
    -- 2496개. 마지막 133개는 앞 글의 사본(다른 게시판, 같은 제목·본문)
    insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,fetched_at,body,deadline,images,changed_at,change_kind)
      select 's' || src || '/' || i, 's' || src, i::text,
        case when i % 6 = 0 then '[인턴] 하계 인턴 모집 안내 ' else '장학금 신청 안내 공지 ' end || base,
        'https://www.skku.edu/notice/' || i,
        (now() - (base % 50) * interval '1 day')::date,
        now() - (base % 50) * interval '1 day' - (base % 23) * interval '1 hour' + case when i > 2363 then interval '10 minutes' else interval '0' end,
        now(), repeat('신청 기간과 제출 서류를 확인하세요 ' || base || '. ', 60),
        case when base % 4 = 0 then now() + ((base % 40) - 10) * interval '1 day' end, '[]'::jsonb,
        case when base % 90 = 0 then now() - interval '1 day' end, case when base % 90 = 0 then '본문' end
      from (select i, base, case when i > 2363 then 1 + (base * 7 + 3) % 88 else 1 + (base * 7) % 88 end as src
            from (select i, case when i > 2363 then (i - 2363) * 17 else i end as base from generate_series(1,2496) i) x) y;
    insert into public.user_source_subscriptions(user_id,source_id,created_at)
      select ${U}, 's' || (1 + (u * 13 + k * 17) % 78), now() - interval '25 days' from generate_series(1,49) u, generate_series(0,4) k
      on conflict do nothing;
    insert into public.user_profiles(user_id,programs,onboarded_at,updated_at,university_3p_internship_selected,dept_internship_done,university_3p_internship_done)
      select ${U}, case when u % 3 = 0 then '[{"college":"소프트웨어융합대학","department":"소프트웨어학과"}]'::jsonb
                        else '[{"college":"경영대학","department":"경영학과"}]'::jsonb end,
        case when u <= 40 then now() - interval '30 days' end, now() - (u % 40) * interval '1 day', true, false, false
      from generate_series(1,49) u;
    insert into public.user_byok_keys(user_id,ciphertext,key_hint,model,used_on,used_today,created_at)
      select ${U}, repeat('x',60), 'abcd', 'gemini-2.5-flash', current_date, u * 4, now() - interval '25 days' from generate_series(1,11) u;
    insert into public.user_ai_keys(user_id,provider,ciphertext,key_hint,model,created_at)
      values ('${uid(12)}','groq',repeat('x',60),'abcd','openai/gpt-oss-120b',now() - interval '25 days');
    insert into public.user_preferences(user_id,keywords,excluded_keywords)
      select ${U}, array['장학','하계 인턴','없는말'], array['마감'] from generate_series(1,49) u on conflict (user_id) do nothing;
    insert into public.user_push_subscriptions(id,user_id,endpoint,p256dh,auth_secret,created_at)
      select ('10000000-0000-0000-0000-' || lpad(d::text,12,'0'))::uuid, ${U.replaceAll('u::text', '(1 + d % 13)::text')},
        'https://fcm.googleapis.com/fcm/send/' || d, repeat('A',87), repeat('A',22), now() - interval '20 days'
      from generate_series(1,17) d;
  `);
  // 사본 글도 섞이도록 사용자·글 순번의 나머지로 고른다. 일부 사본은 비워 둔다(복사 대상).
  const pairs = (table, total) => `
    select ${U} as user_id, n.id as notice_id, row_number() over () as r
    from generate_series(1,49) u cross join (select id, article_no::int as i from public.platform_notices) n
    where (u * 31 + n.i) % 100 < ${Math.ceil(total / (49 * 2496) * 100) + 1}
    limit ${total}`;
  await db.exec(`
    insert into public.user_notice_judgments(user_id,notice_id,verdict,reason,model,created_at,summary,deadline_checked)
      select user_id, notice_id, case r % 5 when 0 then 'relevant' when 1 then 'maybe' else 'not_relevant' end,
        '이유', 'm', now() - (r % 200) * interval '1 hour', '요약', true from (${pairs('j', 21600)}) p;
    insert into public.user_notice_translations(user_id,notice_id,title,body,model,attempts,updated_at)
      select user_id, notice_id, '제목', '본문', 'm', 1, now() from (${pairs('t', 271)}) p on conflict do nothing;
    insert into public.user_notice_graduation_assessments(user_id,notice_id,status,requested_at,input_hash,ruleset_version,ai_status,assessed_at)
      select user_id, notice_id, 'READY', now() - interval '3 days', 'h', 'v', case when r % 6 = 0 then 'used' else 'no_key' end,
        now() - (2 + r % 300) * interval '1 hour' from (
          select ${U} as user_id, n.id as notice_id, row_number() over () as r
          from generate_series(1,49) u cross join (select id, article_no::int as i from public.platform_notices) n
          where (u * 7 + n.i * 3) % 100 < 36 limit 42425) p;
    insert into public.platform_ocr_cache(content_sha256,engine_version,extracted_text,processed_at)
      select lpad(to_hex(g),64,'0'), 'e1', repeat('장학금 안내 그림 글자 ', 30), now() - (g % 40) * interval '1 day' from generate_series(1,1060) g;
    insert into public.platform_notice_images(notice_id,image_url,content_sha256,engine_version,status,last_attempt_at)
      select 's' || (1 + (i * 7) % 88) || '/' || i, 'https://x.example/' || g, lpad(to_hex(1 + g % 1060),64,'0'), 'e1', 'ready', now()
      from (select g, 1 + (g * 2) % 2300 as i from generate_series(1,1366) g) x;
    update public.platform_notices n set images = i.urls from (
      select notice_id, jsonb_agg(image_url) as urls from public.platform_notice_images group by notice_id) i where i.notice_id = n.id;
    insert into public.user_notification_history(user_id,subscription_id,notice_id,kind,status,updated_at,attempt_count)
      select d.user_id, d.id, n.id, 'new_notice', 'sent', now(), 1
      from public.user_push_subscriptions d
      join public.user_source_subscriptions s on s.user_id = d.user_id
      join public.platform_notices n on n.source_id = s.source_id and n.first_seen < now() - interval '1 day'
      limit 3448;
    analyze;
  `);
  return db;
}
