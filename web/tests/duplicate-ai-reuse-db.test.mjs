import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

// 같은 공지의 사본: 번역·졸업요건 대기열에서 빼고, 대표가 바뀌면 사본의 AI 결과를 복사해 다시 부르지 않는다.
test('duplicate AI: copies skip queues, results are reused for the new representative, isolated per user', async () => {
  const db = new PGlite();
  const u = '00000000-0000-0000-0000-000000000001';
  const v = '00000000-0000-0000-0000-000000000002';
  const sql = (name) => readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8');
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create table platform_sources (id text primary key, external boolean not null default false);
      create table platform_notices (id text primary key, source_id text not null, title text not null, posted_on date not null,
        first_seen timestamptz not null, body text, dup_key text, fetched_at timestamptz default now(), deadline timestamptz);
      create table platform_notice_images (notice_id text, image_url text, status text, content_sha256 text, engine_version text);
      create table platform_ocr_cache (content_sha256 text, engine_version text, extracted_text text, processed_at timestamptz);
      create table user_source_subscriptions (user_id uuid, source_id text, notifications_enabled boolean not null default true);
      create table user_byok_keys (user_id uuid, disabled_at timestamptz, used_on date, used_today int);
      create table user_profiles (user_id uuid, onboarded_at timestamptz, programs jsonb, dept_internship_done boolean,
        university_3p_internship_done boolean, university_3p_internship_selected boolean, updated_at timestamptz default now());
      create table user_notice_judgments (user_id uuid, notice_id text, verdict text, reason text, model text,
        created_at timestamptz default now(), summary text, deadline timestamptz, deadline_kind text, deadline_checked boolean default false,
        primary key (user_id, notice_id));
      create table user_notice_translations (user_id uuid, notice_id text, title text, body text, model text, attempts int, updated_at timestamptz,
        primary key (user_id, notice_id));
      create table user_notice_graduation_assessments (user_id uuid, notice_id text, status text default 'PENDING',
        requested_at timestamptz default now(), input_hash text, ruleset_version text, extractor_version text, ai_status text, model text,
        department jsonb, university_3p jsonb, facts jsonb, assessed_at timestamptz, primary key (user_id, notice_id));
      create function is_graduation_candidate_notice(t text, s text, e boolean) returns boolean language sql as $$ select true $$;
      insert into platform_sources values ('skku', false), ('biz', false);`);
    await db.exec('set check_function_bodies = off');
    for (const f of ['20261112110000_duplicate_notices.sql', '20261112120000_duplicate_notices_image_only.sql',
      '20261112130000_duplicate_notices_ocr_text.sql', '20261112140000_duplicate_notices_title_only_for_image.sql',
      '20261112170000_duplicate_external_company_title.sql']) await db.exec(await sql(f));
    await db.exec(await sql('20261113120000_dedupe_duplicate_ai.sql'));
    // 두 번 적용해도 같다(멱등).
    await db.exec(await sql('20261113120000_dedupe_duplicate_ai.sql'));
    const long = '장학금 신청 안내입니다. 신청 기간과 제출 서류를 확인하세요. '.repeat(4);
    const eng = 'Internship program announcement for software engineers. Please apply before the deadline. '.repeat(3);
    await db.exec(`insert into platform_notices (id, source_id, title, posted_on, first_seen, body) values
      ('skku/1','skku','[장학] 동계 장학금 신청 안내',current_date - 2, now() - interval '2 days','${long}'),
      ('biz/9','biz','[장학] 동계 장학금 신청 안내',current_date - 1, now() - interval '1 day','${long}'),
      ('skku/2','skku','Internship program for software engineers',current_date - 2, now() - interval '2 days','${eng}'),
      ('biz/10','biz','Internship program for software engineers',current_date - 1, now() - interval '1 day','${eng}');
      update platform_notices set dup_key = 'k1' where id in ('skku/1','biz/9');
      update platform_notices set dup_key = 'k2' where id in ('skku/2','biz/10');
      insert into user_byok_keys values ('${u}', null, null, 0);
      insert into user_profiles (user_id, onboarded_at, programs, university_3p_internship_selected) values ('${u}', now(), '[]', true);
      insert into user_source_subscriptions values ('${u}', 'biz'), ('${v}', 'biz');`);
    const n = async (q, args = []) => (await db.query(q, args)).rows[0].n;
    // u는 biz만 구독했다 → biz/9가 대표(보이는 글 중 먼저). 판정·번역·졸업요건이 biz/9에 있다.
    await db.exec(`insert into user_notice_judgments (user_id, notice_id, verdict, reason, model, summary) values
        ('${u}','biz/9','relevant','관련 있어요','m','요약'), ('${v}','biz/9','not_relevant','아님','m',null);
      insert into user_notice_translations values ('${u}','biz/10','번역 제목','번역 본문','m',1,now());
      insert into user_notice_graduation_assessments (user_id, notice_id, status, input_hash, ruleset_version, ai_status, assessed_at)
        values ('${u}','biz/9','READY','h1','r1','used',now()), ('${u}','biz/10','PENDING',null,null,null,null);`);
    assert.equal(await n('select reuse_duplicate_ai() n'), 0);   // 아직 skku를 구독하지 않았다 → 대표는 biz/9 그대로
    // u가 skku를 구독 → skku/1이 대표가 되고, biz/9 사본의 판정과 졸업요건이 복사된다(번역은 biz/10→skku/2).
    await db.exec(`insert into user_source_subscriptions values ('${u}', 'skku')`);
    assert.equal(await n('select reuse_duplicate_ai() n'), 3);
    assert.equal(await n(`select count(*)::int n from user_notice_judgments where user_id='${u}' and notice_id='skku/1' and reason='관련 있어요' and summary='요약'`), 1);
    assert.equal(await n(`select count(*)::int n from user_notice_translations where user_id='${u}' and notice_id='skku/2' and title='번역 제목'`), 1);
    assert.equal(await n(`select count(*)::int n from user_notice_graduation_assessments where user_id='${u}' and notice_id='skku/1' and status='READY' and input_hash='h1'`), 1); // PENDING인 biz/10 행은 복사하지 않는다
    assert.equal(await n(`select count(*)::int n from user_notice_graduation_assessments where user_id='${u}' and notice_id='skku/2'`), 0);
    assert.equal(await n('select reuse_duplicate_ai() n'), 0);   // 두 번째 호출은 복사할 것이 없다
    // 격리: 다른 사용자(skku 미구독)에게는 아무것도 생기지 않는다.
    assert.equal(await n(`select count(*)::int n from user_notice_judgments where user_id='${v}'`), 1);
    assert.equal(await n(`select count(*)::int n from user_notice_judgments where user_id='${v}' and notice_id='skku/1'`), 0);
    // 사본은 번역·졸업요건 대기열에 들어가지 않는다. (u는 skku 구독 → biz 쪽이 사본)
    await db.exec(`delete from user_notice_graduation_assessments where user_id='${u}'`);
    await db.exec(`insert into user_byok_keys values ('${v}', null, null, 0)`);
    await db.exec(`insert into user_notice_translations values ('${u}','skku/2','x','y','m',1,now()) on conflict do nothing`);
    assert.equal(await n(`select count(*)::int n from list_byok_pending_translation('${u}', 3) where notice_id = 'biz/10'`), 0);
    assert.equal(await n(`select count(*)::int n from list_byok_pending_translation('${v}', 3) where notice_id = 'biz/10'`), 1); // v는 biz만 → 대표
    await db.exec('select enqueue_graduation_assessments(50)');
    const queued = (await db.query(`select user_id, notice_id from user_notice_graduation_assessments order by 1, 2`)).rows;
    assert.ok(!queued.some((r) => r.user_id === u && r.notice_id.startsWith('biz/')), JSON.stringify(queued)); // u의 사본 biz/*
    assert.ok(queued.some((r) => r.user_id === u && r.notice_id === 'skku/1'));
    // 권한: anon·authenticated는 실행할 수 없고 service_role만 된다.
    for (const role of ['anon', 'authenticated']) {
      assert.equal(await n(`select has_function_privilege('${role}', 'public.reuse_duplicate_ai(integer)', 'execute') n`), false);
    }
    assert.equal(await n(`select has_function_privilege('service_role', 'public.reuse_duplicate_ai(integer)', 'execute') n`), true);
  } finally { await db.close(); }
});


// 대표 글의 결과를 대기열에서 빠진 사본에도 복사한다(사본은 판정·번역 대기열에서 빠지므로 "AI 확인 전"에 갇힌다).
test('duplicate AI: representative results are copied to loser copies only when safe', async () => {
  const db = new PGlite();
  const u = '00000000-0000-0000-0000-000000000001';
  const v = '00000000-0000-0000-0000-000000000002';
  const sql = (name) => readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8');
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create table platform_sources (id text primary key, external boolean not null default false);
      create table platform_notices (id text primary key, source_id text not null, title text not null, posted_on date not null,
        first_seen timestamptz not null, body text, dup_key text, fetched_at timestamptz default now(), deadline timestamptz);
      create table platform_notice_images (notice_id text, image_url text, status text, content_sha256 text, engine_version text);
      create table platform_ocr_cache (content_sha256 text, engine_version text, extracted_text text, processed_at timestamptz);
      create table user_source_subscriptions (user_id uuid, source_id text, notifications_enabled boolean not null default true);
      create table user_byok_keys (user_id uuid, disabled_at timestamptz, used_on date, used_today int);
      create table user_profiles (user_id uuid, onboarded_at timestamptz, programs jsonb, dept_internship_done boolean,
        university_3p_internship_done boolean, university_3p_internship_selected boolean, updated_at timestamptz default now());
      create table user_notice_judgments (user_id uuid, notice_id text, verdict text, reason text, model text,
        created_at timestamptz default now(), summary text, deadline timestamptz, deadline_kind text, deadline_checked boolean default false,
        primary key (user_id, notice_id));
      create table user_notice_translations (user_id uuid, notice_id text, title text, body text, model text, attempts int, updated_at timestamptz,
        primary key (user_id, notice_id));
      create table user_notice_graduation_assessments (user_id uuid, notice_id text, status text default 'PENDING',
        requested_at timestamptz default now(), input_hash text, ruleset_version text, extractor_version text, ai_status text, model text,
        department jsonb, university_3p jsonb, facts jsonb, assessed_at timestamptz, primary key (user_id, notice_id));
      create function is_graduation_candidate_notice(t text, s text, e boolean) returns boolean language sql as $$ select true $$;
      insert into platform_sources values ('skku', false), ('biz', false), ('zed', false);`);
    await db.exec('set check_function_bodies = off');
    for (const f of ['20261112110000_duplicate_notices.sql', '20261112120000_duplicate_notices_image_only.sql',
      '20261112130000_duplicate_notices_ocr_text.sql', '20261112140000_duplicate_notices_title_only_for_image.sql',
      '20261112170000_duplicate_external_company_title.sql', '20261113120000_dedupe_duplicate_ai.sql',
      '20261130100000_copy_ai_to_duplicate_copies.sql']) await db.exec(await sql(f));
    const body = '장학금 신청 안내입니다. 신청 기간과 제출 서류를 확인하세요. '.repeat(4);
    const rows = [
      ['skku/a', 'skku', '2026-11-10', '2026-11-10 01:00+00', 'ka'], ['biz/a', 'biz', '2026-11-11', '2026-11-11 01:00+00', 'ka'],
      ['skku/b', 'skku', '2026-11-10', '2026-11-10 01:00+00', 'kb'], ['biz/b', 'biz', '2026-11-11', '2026-11-11 01:00+00', 'kb'],
      ['skku/c1', 'skku', '2026-11-10', '2026-11-10 01:00+00', 'kc'], ['skku/c2', 'skku', '2026-11-11', '2026-11-11 01:00+00', 'kc'],
      ['skku/d', 'skku', '2026-11-10', '2026-11-10 01:00+00', 'kd'], ['biz/d', 'biz', '2026-11-14', '2026-11-14 01:00+00', 'kd'],
      ['zed/e', 'zed', '2026-11-10', '2026-11-10 01:00+00', 'ke'], ['biz/e', 'biz', '2026-11-11', '2026-11-11 01:00+00', 'ke'],
      ['skku/f', 'skku', '2026-11-10', '2026-11-10 01:00+00', 'kf'], ['biz/f', 'biz', '2026-11-11', '2026-11-11 01:00+00', 'kf'],
      ['skku/g', 'skku', '2026-11-10', '2026-11-10 01:00+00', 'kg'], ['biz/g', 'biz', '2026-11-11', '2026-11-11 01:00+00', 'kg'],
    ];
    for (const [id, s, d, f, k] of rows) {
      await db.exec(`insert into platform_notices (id, source_id, title, posted_on, first_seen, body)
        values ('${id}','${s}','t ${id}','${d}','${f}','${body}'); update platform_notices set dup_key='${k}', dup_text_key=null where id='${id}';`);
    }
    await db.exec(`insert into user_source_subscriptions values ('${u}','skku'),('${u}','biz'),('${v}','skku');
      insert into user_notice_judgments (user_id, notice_id, verdict, reason, model, summary, deadline, deadline_kind, deadline_checked) values
        ('${u}','skku/a','relevant','관련 있어요','m','요약 a','2026-12-01 00:00+00','apply',true),
        ('${u}','skku/b','relevant','관련 있어요','m','요약 b',null,null,false),
        ('${u}','biz/b','not_relevant','이미 판정','m',null,null,null,false),
        ('${u}','skku/c1','relevant','같은 게시판','m',null,null,null,false),
        ('${u}','skku/d','relevant','4일 차이','m',null,null,null,false),
        ('${u}','zed/e','relevant','구독 안 한 게시판','m',null,null,null,false),
        ('${v}','skku/f','relevant','다른 사용자','m',null,null,null,false);
      insert into user_notice_translations values ('${u}','skku/g','번역 제목','번역 본문','m',1,now());`);
    const n = async (q) => (await db.query(q)).rows[0].n;
    const has = (user, id) => n(`select count(*)::int n from user_notice_judgments where user_id='${user}' and notice_id='${id}'`);
    await db.exec('select reuse_duplicate_ai()');
    // (a) 대표가 판정한 글의 사본(다른 구독 게시판)에 같은 결과가 생긴다.
    assert.equal(await n(`select count(*)::int n from user_notice_judgments where user_id='${u}' and notice_id='biz/a'
      and verdict='relevant' and summary='요약 a' and deadline='2026-12-01 00:00+00' and deadline_checked`), 1);
    // (b) 이미 판정한 사본은 덮어쓰지 않는다.
    assert.equal(await n(`select count(*)::int n from user_notice_judgments where user_id='${u}' and notice_id='biz/b' and reason='이미 판정'`), 1);
    // (c) 같은 게시판의 글은 복사하지 않는다.
    assert.equal(await has(u, 'skku/c2'), 0);
    // (d) 게시일이 4일 벌어지면 복사하지 않는다.
    assert.equal(await has(u, 'biz/d'), 0);
    // (e) 먼저 본 글이 구독 안 한 게시판이면 사본이 아니므로(서버가 직접 판정한다) 복사하지 않는다.
    assert.equal(await has(u, 'biz/e'), 0);
    // (f) 다른 사용자의 판정은 복사하지 않는다.
    assert.equal(await has(u, 'biz/f'), 0);
    assert.equal(await has(u, 'skku/f'), 0);
    assert.equal(await has(v, 'biz/f'), 0);   // v는 biz를 구독하지 않아 사본을 볼 수 없다
    // (g) 번역도 사본에 복사한다.
    assert.equal(await n(`select count(*)::int n from user_notice_translations where user_id='${u}' and notice_id='biz/g' and title='번역 제목'`), 1);
    assert.equal(await n('select reuse_duplicate_ai() n'), 0);   // 두 번째 호출은 복사할 것이 없다
    for (const role of ['anon', 'authenticated']) {
      assert.equal(await n(`select has_function_privilege('${role}', 'public.reuse_duplicate_ai(integer)', 'execute') n`), false);
    }
    assert.equal(await n(`select has_function_privilege('service_role', 'public.reuse_duplicate_ai(integer)', 'execute') n`), true);
  } finally { await db.close(); }
});

// 사본 복사의 안전 조건: 볼 수 있는 사본만, 대표의 결과만, 최근 글만, 한도는 서로 다른 대상 기준.
test('duplicate AI: copy rules (visibility, representative only, recency, distinct limit)', async () => {
  const db = new PGlite();
  const u = '00000000-0000-0000-0000-000000000001';
  const sql = (name) => readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8');
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create table platform_sources (id text primary key, external boolean not null default false);
      create table platform_notices (id text primary key, source_id text not null, title text not null, posted_on date not null,
        first_seen timestamptz not null, body text, dup_key text, fetched_at timestamptz default now(), deadline timestamptz);
      create table platform_notice_images (notice_id text, image_url text, status text, content_sha256 text, engine_version text);
      create table platform_ocr_cache (content_sha256 text, engine_version text, extracted_text text, processed_at timestamptz);
      create table user_source_subscriptions (user_id uuid, source_id text, notifications_enabled boolean not null default true);
      create table user_byok_keys (user_id uuid, disabled_at timestamptz, used_on date, used_today int);
      create table user_profiles (user_id uuid, onboarded_at timestamptz, programs jsonb, dept_internship_done boolean,
        university_3p_internship_done boolean, university_3p_internship_selected boolean, updated_at timestamptz default now());
      create table user_notice_judgments (user_id uuid, notice_id text, verdict text, reason text, model text,
        created_at timestamptz default now(), summary text, deadline timestamptz, deadline_kind text, deadline_checked boolean default false,
        primary key (user_id, notice_id));
      create table user_notice_translations (user_id uuid, notice_id text, title text, body text, model text, attempts int, updated_at timestamptz,
        primary key (user_id, notice_id));
      create table user_notice_graduation_assessments (user_id uuid, notice_id text, status text default 'PENDING',
        requested_at timestamptz default now(), input_hash text, ruleset_version text, extractor_version text, ai_status text, model text,
        department jsonb, university_3p jsonb, facts jsonb, assessed_at timestamptz, primary key (user_id, notice_id));
      create function is_graduation_candidate_notice(t text, s text, e boolean) returns boolean language sql as $$ select true $$;
      insert into platform_sources values ('skku', false), ('biz', false), ('zed', false), ('ext', true), ('s1', false), ('s2', false), ('s3', false);`);
    await db.exec('set check_function_bodies = off');
    for (const f of ['20261112110000_duplicate_notices.sql', '20261112120000_duplicate_notices_image_only.sql',
      '20261112130000_duplicate_notices_ocr_text.sql', '20261112140000_duplicate_notices_title_only_for_image.sql',
      '20261112170000_duplicate_external_company_title.sql', '20261113120000_dedupe_duplicate_ai.sql',
      '20261130100000_copy_ai_to_duplicate_copies.sql']) await db.exec(await sql(f));
    const body = '장학금 신청 안내입니다. 신청 기간과 제출 서류를 확인하세요. '.repeat(4);
    const day = (k) => `now() - interval '${k} days'`;
    const rows = [
      ['skku/h', 'skku', 5, 'kh'], ['zed/h', 'zed', 4, 'kh'], ['ext/h', 'ext', 4, 'kh'],
      ['s1/r', 's1', 6, 'kr'], ['s2/r', 's2', 5, 'kr'], ['s3/r', 's3', 4, 'kr'],
      ['skku/o', 'skku', 41, 'ko'], ['biz/o', 'biz', 40, 'ko'],
      ['s1/l', 's1', 6, 'kl'], ['s2/l', 's2', 5, 'kl'], ['s3/l', 's3', 4, 'kl'],
    ];
    for (const [id, s, ago, k] of rows) {
      await db.exec(`insert into platform_notices (id, source_id, title, posted_on, first_seen, body)
        values ('${id}','${s}','t ${id}', (${day(ago)})::date, ${day(ago)}, '${body}'); update platform_notices set dup_key='${k}', dup_text_key=null where id='${id}';`);
    }
    await db.exec(`insert into user_source_subscriptions values ('${u}','skku'),('${u}','biz'),('${u}','s1'),('${u}','s2'),('${u}','s3');
      insert into user_notice_judgments (user_id, notice_id, verdict, reason, model) values
        ('${u}','skku/h','relevant','대표','m'), ('${u}','s2/r','not_relevant','사본 결과','m'),
        ('${u}','skku/o','relevant','오래됨','m'),
        ('${u}','s1/l','relevant','첫째','m'), ('${u}','s2/l','relevant','둘째','m');`);
    const has = async (id) => (await db.query(`select count(*)::int n from user_notice_judgments where user_id='${u}' and notice_id='${id}'`)).rows[0].n;
    await db.exec('select reuse_duplicate_ai(1000)');
    assert.equal(await has('zed/h'), 0);   // 구독 안 한 비외부 게시판
    assert.equal(await has('ext/h'), 1);   // 외부 게시판
    // 대표가 아닌 사본 B의 결과는 먼저 대표 A로 모이고(블록 a), C는 A를 거친 값만 받는다.
    assert.equal((await db.query(`select reason r from user_notice_judgments where user_id='${u}' and notice_id='s1/r'`)).rows[0]?.r, '사본 결과');
    assert.equal(await has('biz/o'), 0);   // 40일 전 마감 없는 글
    assert.equal(await has('s3/l'), 1);
    await db.exec(`delete from user_notice_judgments where notice_id='s3/l'`);
    await db.exec(`delete from user_notice_judgments where notice_id='s3/r'; update user_notice_judgments set reason='대표 결과' where notice_id='s1/r'`);
    await db.exec('select reuse_duplicate_ai(1000)');
    assert.equal((await db.query(`select reason r from user_notice_judgments where user_id='${u}' and notice_id='s3/r'`)).rows[0]?.r, '대표 결과');
    await db.exec(`delete from user_notice_judgments where notice_id='s3/l'`);
    // 한도: s1/l, s2/l 두 판정이 s3/l 하나를 가리켜도 p_limit=1이면 1건이 들어간다.
    assert.equal((await db.query('select reuse_duplicate_ai(1) n')).rows[0].n, 1);
    assert.equal(await has('s3/l'), 1);
  } finally { await db.close(); }
});
