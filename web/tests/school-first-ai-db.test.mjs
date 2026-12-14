import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

// 성균관대 공지를 인턴 공고보다 먼저(20261205110000): 인턴십 요건 대기열·처리 순서, 한도 재확인은 최근 7일·마감 전만.
const A = '00000000-0000-0000-0000-00000000000a';
const long = 'x'.repeat(60);

async function setup() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions; insert into auth.users values ('${A}');`);
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.exec(`insert into platform_sources(id,name,url,external) values ('school','학교','https://www.skku.edu/notice',false), ('ext','외부','https://jasoseol.com/list',true);
    insert into user_source_subscriptions(user_id,source_id,created_at) values ('${A}','school',now()-interval '2 days');
    insert into user_byok_keys(user_id,ciphertext,key_hint,model,created_at) values ('${A}','${long}','abcd','gemini-2.5-flash',now()-interval '2 days');
    insert into user_ai_keys(user_id,provider,ciphertext,key_hint,model,created_at) values ('${A}','groq','${long}','abcd','llama-3.1-8b-instant',now()-interval '2 days');
    insert into user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
      values ('${A}','https://fcm.googleapis.com/fcm/send/test','${'A'.repeat(87)}','${'A'.repeat(22)}',now()-interval '2 days');`);
  return db;
}
const add = (db, id, source, days, { deadline = null } = {}) => db.query(
  `insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,deadline,body,fetched_at)
   values ($1,$2,split_part($1,'/',2),'[회사] 개발 인턴 모집','https://www.skku.edu/notice?articleNo=1',(now() at time zone 'Asia/Seoul')::date,
           now()-($3 || ' days')::interval,$4::timestamptz,'본문이에요',now())`, [id, source, String(days), deadline]);
const profile = (db) => db.exec(`insert into user_profiles(user_id,programs,onboarded_at,university_3p_internship_done,university_3p_internship_selected)
  values ('${A}','[{"college":"소프트웨어융합대학","department":"소프트웨어학과"}]'::jsonb,now(),false,true);
  update user_profiles set updated_at = now() - interval '30 days'`);   // 프로필이 바뀌어 다시 넣는 갈래와 섞이지 않게
const asService = async (db, sql) => { await db.exec('set role service_role'); const r = await db.query(sql); await db.exec('reset role'); return r.rows; };

test('new internship checks and their processing put school notices before external postings', async () => {
  const db = await setup();
  try {
    await profile(db);
    await add(db, 'ext/1', 'ext', 0.1);        // 외부 공고가 더 새 글이어도
    await add(db, 'school/1', 'school', 1);    // 학교 공지를 먼저
    await asService(db, 'select public.enqueue_graduation_assessments(1)');
    const queued = (await db.query('select notice_id from user_notice_graduation_assessments')).rows.map((r) => r.notice_id);
    assert.deepEqual(queued, ['school/1']);
    await asService(db, 'select public.enqueue_graduation_assessments(5)');
    const order = (await asService(db, 'select notice_id from public.list_graduation_requests(5)')).map((r) => r.notice_id);
    assert.deepEqual(order, ['school/1', 'ext/1']);
  } finally { await db.close(); }
});

test('limited checks are retried only for recent open notices, school first', async () => {
  const db = await setup();
  try {
    await profile(db);
    await add(db, 'ext/7', 'ext', 10);
    await add(db, 'ext/8', 'ext', 1, { deadline: new Date(Date.now() - 3600_000).toISOString() });
    await add(db, 'ext/9', 'ext', 1);
    await add(db, 'school/4', 'school', 2);
    await db.exec(`insert into user_notice_graduation_assessments(user_id,notice_id,status,ai_status,assessed_at)
      select '${A}', id, 'READY', 'limit', now() - interval '2 hours' from platform_notices`);
    await asService(db, 'select public.enqueue_graduation_assessments(0)');
    const pending = (await db.query(`select notice_id from user_notice_graduation_assessments where status='PENDING' order by notice_id`)).rows.map((r) => r.notice_id);
    assert.deepEqual(pending, ['ext/9', 'school/4']);   // 7일 넘은 글·마감된 글은 다시 넣지 않는다
    const order = (await asService(db, 'select notice_id from public.list_graduation_requests(5)')).map((r) => r.notice_id);
    assert.deepEqual(order, ['school/4', 'ext/9']);
  } finally { await db.close(); }
});

test('a Groq-only account also gets its limited internship checks retried', async () => {
  const db = await setup();
  try {
    await profile(db);
    await db.exec(`delete from user_byok_keys`);   // Gemini 키 없이 Groq만
    await add(db, 'ext/9', 'ext', 1);
    await db.exec(`insert into user_notice_graduation_assessments(user_id,notice_id,status,ai_status,assessed_at)
      values ('${A}','ext/9','READY','limit',now() - interval '2 hours')`);
    await asService(db, 'select public.enqueue_graduation_assessments(0)');
    assert.equal((await db.query(`select status from user_notice_graduation_assessments`)).rows[0].status, 'PENDING');
  } finally { await db.close(); }
});

test('existing internship posting pictures move behind school pictures in the OCR queue', async () => {
  const db = await setup();
  try {
    await add(db, 'ext/9', 'ext', 1);
    await add(db, 'school/4', 'school', 1);
    await db.exec(`insert into platform_notice_images(notice_id,image_url,priority) values ('ext/9','https://a/x.png',0), ('school/4','https://a/y.png',0)`);
    const file = new URL('../../supabase/migrations/20261205110000_school_first_ai.sql', import.meta.url);
    await db.exec(await readFile(file, 'utf8'));   // 다시 적용해도 같다(멱등)
    const rows = (await db.query('select notice_id, priority from platform_notice_images order by notice_id')).rows;
    assert.deepEqual(rows.map((r) => [r.notice_id, r.priority]), [['ext/9', 1], ['school/4', 0]]);
  } finally { await db.close(); }
});
