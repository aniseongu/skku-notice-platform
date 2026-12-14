import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

// 모든 AI 결과가 끝난 뒤에 보이고 알린다(20261205100000): 학교 판정 대기열은 본문·그림을 6시간 기다리고(목록 상한 24시간보다 먼저 판정),
// AI 한도로 AI 없이 끝난 인턴십 요건은 다시 확인할 때까지 기다린다.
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

const queue = async (db) => {
  await db.exec('set role service_role');
  const rows = (await db.query(`select notice_id from public.list_byok_pending_school('${A}', 6)`)).rows.map((r) => r.notice_id);
  await db.exec('reset role');
  return rows;
};

test('school judging waits for the body instead of judging the title after 20 minutes', async () => {
  const db = await setup();
  try {
    await add(db, 'school/1', 'school', 1, { fetched: false });
    await add(db, 'school/2', 'school', 7, { fetched: false });
    assert.deepEqual(await queue(db), ['school/2']);   // 6시간이 지나면 제목만으로라도 판정한다(목록 상한 24시간 전에)
    assert.equal((await state(db, 'school/1')).w, true);
    assert.equal((await state(db, 'school/2')).w, true);   // 판정이 생기기 전에는 여전히 숨기고 알리지 않는다
  } finally { await db.close(); }
});

test('school judging waits for picture reading up to 6 hours, not 2 hours', async () => {
  const db = await setup();
  try {
    await add(db, 'school/1', 'school', 3, { images: '["https://a/p.png"]' });
    await db.exec(`insert into platform_notice_images(notice_id,image_url,status,last_attempt_at) values ('school/1','https://a/p.png','pending',now())`);
    assert.deepEqual(await queue(db), []);
    await db.exec(`insert into platform_ocr_cache(content_sha256,engine_version,extracted_text) values (repeat('a',64),'e','일정표');
      update platform_notice_images set status='ready', content_sha256=repeat('a',64), engine_version='e' where notice_id='school/1'`);
    assert.deepEqual(await queue(db), ['school/1']);
  } finally { await db.close(); }
});

test('an internship check finished without AI because of the daily limit keeps the notice waiting', async () => {
  const db = await setup();
  try {
    await add(db, 'school/1', 'school', 1, { body: '본문이 있는 공지입니다' });
    await db.exec(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${A}','school/1','relevant','이유예요','m')`);
    assert.equal((await state(db, 'school/1')).w, false);
    await db.exec(`insert into user_notice_graduation_assessments(user_id,notice_id,status,ai_status,assessed_at) values ('${A}','school/1','READY','limit',now())`);
    assert.deepEqual(await state(db, 'school/1'), { w: true, pushed: false });
    await db.exec(`update user_notice_graduation_assessments set ai_status='used'`);
    assert.equal((await state(db, 'school/1')).w, false);
    // AI를 꺼 두었으면 다시 확인하지 않으므로 기다리지 않는다.
    await db.exec(`update user_notice_graduation_assessments set ai_status='unavailable';
      insert into user_ai_preferences(user_id,ai_enabled) values ('${A}',false)`);
    assert.equal((await state(db, 'school/1')).w, false);
  } finally { await db.close(); }
});

test('the 24 hour limit still ends waiting for a limited internship check', async () => {
  const db = await setup();
  try {
    await add(db, 'school/1', 'school', 25, { body: '본문이 있는 공지입니다' });
    await db.exec(`insert into user_notice_graduation_assessments(user_id,notice_id,status,ai_status,assessed_at) values ('${A}','school/1','READY','limit',now())`);
    assert.equal((await state(db, 'school/1')).w, false);
  } finally { await db.close(); }
});

test('a body arriving after a title-only judgment clears the judgment so it is judged again', async () => {
  const db = await setup();
  try {
    await add(db, 'school/1', 'school', 7, { fetched: false });
    await db.exec(`update platform_notices set body = null where id = 'school/1';
      insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${A}','school/1','relevant','제목만 봤어요','m')`);
    await db.exec(`update platform_notices set body = '' , fetched_at = now() where id = 'school/1'`);   // 빈 본문은 지우지 않는다
    assert.equal((await db.query('select count(*)::int as n from user_notice_judgments')).rows[0].n, 1);
    await db.exec(`update platform_notices set body = '모집 기간과 대상이 적힌 본문' where id = 'school/1'`);
    assert.equal((await db.query('select count(*)::int as n from user_notice_judgments')).rows[0].n, 0);
    assert.equal((await state(db, 'school/1')).w, true);
  } finally { await db.close(); }
});
