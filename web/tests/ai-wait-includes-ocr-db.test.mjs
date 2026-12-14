import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

// 본문·그림 읽기가 끝나기 전에도 AI 확인 전으로 본다(20261201120000). 대기열 준비 조건은 list_byok_pending에만 있다.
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
const add = (db, id, source, hours, { body = '', fetched = true, images = '[]' } = {}) => db.query(
  `insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,body,fetched_at,images)
   values ($1,$2,split_part($1,'/',2),'공고 제목입니다','https://www.skku.edu/notice?articleNo=1',(now() at time zone 'Asia/Seoul')::date,
           now()-($3 || ' hours')::interval,$4,${fetched ? "now()" : 'null'},$5::jsonb)`, [id, source, String(hours), body, images]);
const state = async (db, id) => {
  await db.exec('set role service_role');
  const [{ w }] = (await db.query('select public.notice_ai_waiting($1, $2) as w', [A, id])).rows;
  const ready = (await db.query('select notice_id from public.list_notice_push_candidates(50)')).rows.map((r) => r.notice_id);
  await db.exec('reset role');
  return { w, pushed: ready.includes(id) };
};

test('school notice with no body and pending OCR is waiting and its push is held', async () => {
  const db = await setup();
  try {
    await add(db, 'school/1', 'school', 1, { images: '["https://a/p.png"]' });
    await db.exec(`insert into platform_notice_images(notice_id,image_url,status,last_attempt_at) values ('school/1','https://a/p.png','pending',now())`);
    assert.deepEqual(await state(db, 'school/1'), { w: true, pushed: false });
    await db.exec(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${A}','school/1','relevant','이유예요','m')`);
    assert.equal((await state(db, 'school/1')).w, false);
  } finally { await db.close(); }
});

test('external notice without fetched_at, first seen 1 hour ago, is waiting', async () => {
  const db = await setup();
  try {
    await add(db, 'ext/1', 'ext', 1, { fetched: false });
    assert.equal((await state(db, 'ext/1')).w, true);
  } finally { await db.close(); }
});

test('after 25 hours the notice stops waiting even while OCR is pending', async () => {
  const db = await setup();
  try {
    await add(db, 'school/1', 'school', 25, { images: '["https://a/p.png"]' });
    await add(db, 'ext/1', 'ext', 25, { fetched: false });
    assert.equal((await state(db, 'school/1')).w, false);
    assert.equal((await state(db, 'ext/1')).w, false);
  } finally { await db.close(); }
});

test('queue readiness still lives in list_byok_pending', async () => {
  const db = await setup();
  try {
    await add(db, 'ext/1', 'ext', 1, { fetched: false });
    await db.exec('set role service_role');
    const rows = (await db.query(`select notice_id from public.list_byok_pending('${A}')`)).rows;
    await db.exec('reset role');
    assert.equal(rows.length, 0);
  } finally { await db.close(); }
});
