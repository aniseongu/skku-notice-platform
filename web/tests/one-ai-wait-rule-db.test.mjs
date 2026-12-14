import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

// 목록에 뜨는 때와 알림이 나가는 때가 같은 규칙(notice_ai_waiting)을 쓴다(20261201100000_one_ai_wait_rule.sql).
const A = '00000000-0000-0000-0000-00000000000a';
const B = '00000000-0000-0000-0000-00000000000b';
const long = 'x'.repeat(60);

async function setup() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions; insert into auth.users values ('${A}'), ('${B}');`);
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.exec(`insert into platform_sources(id,name,url,external) values ('school','학교','https://www.skku.edu/notice',false), ('ext','외부','https://linkareer.com/list',true);
    insert into user_source_subscriptions(user_id,source_id,created_at) values ('${A}','school',now()-interval '2 days');`);
  return db;
}
const addNotice = (db, id, source, title, hoursAgo, body = '본문 글자') => db.query(
  `insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,body,fetched_at)
   values ($1,$2,split_part($1,'/',2),$3,'https://www.skku.edu/notice?articleNo=1',current_date,now()-($4 || ' hours')::interval,$5,now())`,
  [id, source, title, String(hoursAgo), body]);
const waiting = async (db, notice, user = A) => {
  await db.exec('set role service_role');
  const [{ w }] = (await db.query('select public.notice_ai_waiting($1, $2) as w', [user, notice])).rows;
  const [{ d }] = (await db.query('select public.push_ai_done($1, $2) as d', [user, notice])).rows;
  await db.exec('reset role');
  assert.equal(d, !w, 'push_ai_done is the inverse');
  return w;
};
const gemini = (db, user = A) => db.exec(`insert into user_byok_keys(user_id,ciphertext,key_hint,model,created_at) values ('${user}','${long}','abcd','gemini-2.5-flash',now()-interval '2 days')`);
const groq = (db, user = A) => db.exec(`insert into user_ai_keys(user_id,provider,ciphertext,key_hint,model,created_at) values ('${user}','groq','${long}','abcd','llama-3.1-8b-instant',now()-interval '2 days')`);
const judged = (db, id, user = A) => db.exec(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${user}','${id}','relevant','이유예요','m')`);
const profile = (db) => db.exec(`insert into user_profiles(user_id,onboarded_at,programs) values ('${A}',now(),'[{"college":"소프트웨어융합대학","department":"소프트웨어학과"}]'::jsonb)`);
const mine = async (db, user) => {
  await db.exec(user ? `set role authenticated; set request.jwt.claim.sub = '${user}'` : `set role authenticated; reset request.jwt.claim.sub`);
  try { return (await db.query('select public.my_ai_waiting_notices() as id')).rows.map((r) => r.id).sort(); }
  finally { await db.exec('reset role'); }
};

test('school notice: waits for the judgment only when the user has a usable Gemini key', async () => {
  const db = await setup();
  try {
    await addNotice(db, 'school/1', 'school', '학교 공지', 5);
    assert.equal(await waiting(db, 'school/1'), false);          // 키 없음
    await gemini(db);
    assert.equal(await waiting(db, 'school/1'), true);
    assert.equal(await waiting(db, 'school/1', B), false);       // 다른 사용자는 영향 없음
    await judged(db, 'school/1', B);
    assert.equal(await waiting(db, 'school/1'), true);           // 다른 사용자의 판정은 내 대기를 풀지 않는다
    await judged(db, 'school/1');
    assert.equal(await waiting(db, 'school/1'), false);
    await db.exec(`delete from user_notice_judgments where user_id='${A}'; insert into user_ai_preferences(user_id,ai_enabled) values ('${A}',false)`);
    assert.equal(await waiting(db, 'school/1'), false);          // AI 꺼짐
    await db.exec(`update user_ai_preferences set ai_enabled = true; update user_byok_keys set disabled_at = now()`);
    assert.equal(await waiting(db, 'school/1'), false);          // 꺼진 키
  } finally { await db.close(); }
});

test('external notice: waits for the relevance judgment with a Gemini or Groq key', async () => {
  const db = await setup();
  try {
    await addNotice(db, 'ext/1', 'ext', '마케팅 공고', 5);
    assert.equal(await waiting(db, 'ext/1'), false);             // 키 없음
    await groq(db);
    assert.equal(await waiting(db, 'ext/1'), true);              // Groq만 있어도 외부 공고 판정은 처리된다
    await judged(db, 'ext/1');
    assert.equal(await waiting(db, 'ext/1'), false);
    await db.exec(`delete from user_notice_judgments; update platform_notices set deadline = now() - interval '1 day'`);
    assert.equal(await waiting(db, 'ext/1'), false);             // 마감된 공고에는 키를 쓰지 않는다
    await db.exec(`update platform_notices set deadline = null, fetched_at = null`);
    assert.equal(await waiting(db, 'ext/1'), true);              // 본문을 아직 못 읽은 공고도 AI 확인 전(대기열 준비와 별개)
  } finally { await db.close(); }
});

test('Groq-only users are not held for school judgments or translations (the queue skips them)', async () => {
  const db = await setup();
  try {
    await groq(db);
    await addNotice(db, 'school/1', 'school', '학교 공지', 5);
    assert.equal(await waiting(db, 'school/1'), false);
  } finally { await db.close(); }
});

test('exceptions: 24 hours old, deadline within a day, duplicate copy', async () => {
  const db = await setup();
  try {
    await gemini(db);
    await addNotice(db, 'school/1', 'school', '오래된 공지', 25);
    await addNotice(db, 'school/2', 'school', '마감 임박', 5);
    await addNotice(db, 'school/3', 'school', '여유 있는 공지', 5);
    await db.exec(`update platform_notices set deadline = now() + interval '5 hours' where id = 'school/2';
      update platform_notices set deadline = now() + interval '3 days' where id = 'school/3'`);
    assert.equal(await waiting(db, 'school/1'), false);
    assert.equal(await waiting(db, 'school/2'), false);
    assert.equal(await waiting(db, 'school/3'), true);
    const same = '장학금 신청 안내입니다. 신청 기간과 제출 서류를 확인하세요. '.repeat(4);
    await addNotice(db, 'school/4', 'school', '[장학] 동계 장학금 신청 안내', 6, same);
    await db.exec(`insert into platform_sources(id,name,url,external) values ('school2','단과대','https://www.skku.edu/b',false);
      insert into user_source_subscriptions(user_id,source_id,created_at) values ('${A}','school2',now()-interval '2 days')`);
    await addNotice(db, 'school2/5', 'school2', '[장학] 동계 장학금 신청 안내', 5, same);
    assert.equal(await waiting(db, 'school/4'), true);           // 대표 글은 기다린다
    assert.equal(await waiting(db, 'school2/5'), false);          // 사본은 기다리지 않는다
  } finally { await db.close(); }
});

test('graduation assessment: PENDING, wanted but no row, READY; non-targets are not held', async () => {
  const db = await setup();
  try {
    await gemini(db);
    await addNotice(db, 'ext/1', 'ext', '백엔드 인턴', 5);
    await judged(db, 'ext/1');
    assert.equal(await waiting(db, 'ext/1'), false);             // 프로필 없음: 대상 아님
    await profile(db);
    assert.equal(await waiting(db, 'ext/1'), true);              // 곧 요청될 글
    await db.exec(`select public.enqueue_graduation_assessments(10)`);
    assert.equal(await waiting(db, 'ext/1'), true);              // PENDING
    await db.exec(`update user_notice_graduation_assessments set status='READY'`);
    assert.equal(await waiting(db, 'ext/1'), false);
    assert.equal(await waiting(db, 'ext/1', B), false);          // 다른 사용자
  } finally { await db.close(); }
});

test('English notice waits for the translation of Gemini users only', async () => {
  const db = await setup();
  try {
    const english = 'Global Internship Program application guide for all students at the university';
    await addNotice(db, 'school/1', 'school', english, 5, english);
    await judged(db, 'school/1');
    assert.equal(await waiting(db, 'school/1'), false);          // 키 없음
    await gemini(db);
    assert.equal(await waiting(db, 'school/1'), true);
    await db.exec(`insert into user_notice_translations(user_id,notice_id,attempts,model) values ('${A}','school/1',2,'m')`);
    assert.equal(await waiting(db, 'school/1'), false);          // 두 번 실패하면 더 기다리지 않는다
    await db.exec(`update user_notice_translations set attempts = 0, title = '번역', body = '본문'`);
    assert.equal(await waiting(db, 'school/1'), false);
  } finally { await db.close(); }
});

test('my_ai_waiting_notices: only my recent waiting notices, auth.uid() only, anon denied', async () => {
  const db = await setup();
  try {
    await gemini(db);
    await addNotice(db, 'school/1', 'school', '기다리는 공지', 5);
    await addNotice(db, 'school/2', 'school', '판정된 공지', 5);
    await addNotice(db, 'school/3', 'school', '오래된 공지', 30);
    await judged(db, 'school/2');
    assert.deepEqual(await mine(db, A), ['school/1']);
    assert.deepEqual(await mine(db, B), []);                     // 키 없는 다른 사용자
    assert.deepEqual(await mine(db, null), []);                  // auth.uid() 없음
    await db.exec('set role anon');
    await assert.rejects(db.query('select public.my_ai_waiting_notices()'), /permission denied/);
    await assert.rejects(db.query('select public.notice_ai_waiting($1, $2)', [A, 'school/1']), /permission denied/);
    await db.exec('reset role');
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${A}'`);
    await assert.rejects(db.query('select public.notice_ai_waiting($1, $2)', [B, 'school/1']), /permission denied/);
    await db.exec('reset role');
  } finally { await db.close(); }
});

test('a re-queued assessment that already had a result does not hide the notice again', async () => {
  const db = await setup();
  try {
    await gemini(db);
    await addNotice(db, 'ext/1', 'ext', '백엔드 인턴', 5);
    await judged(db, 'ext/1');
    await profile(db);
    await db.exec(`select public.enqueue_graduation_assessments(10)`);
    assert.equal(await waiting(db, 'ext/1'), true);              // 처음 요청
    await db.exec(`update user_notice_graduation_assessments set status='PENDING', assessed_at = now()`);
    assert.equal(await waiting(db, 'ext/1'), false);             // 결과가 한 번 나왔던 재판정
  } finally { await db.close(); }
});

test('24 hour and deadline exceptions win on the graduation, translation and external paths', async () => {
  const db = await setup();
  try {
    await gemini(db);
    const english = 'Global Internship Program application guide for all students at the university';
    await addNotice(db, 'ext/1', 'ext', '백엔드 인턴', 5);
    await addNotice(db, 'ext/2', 'ext', '다른 공고 모집', 5);
    await addNotice(db, 'school/1', 'school', english, 5, english);
    await judged(db, 'ext/1');
    await profile(db);
    for (const id of ['ext/1', 'ext/2', 'school/1']) assert.equal(await waiting(db, id), true, id);
    await db.exec(`update platform_notices set deadline = now() + interval '5 hours'`);
    for (const id of ['ext/1', 'ext/2', 'school/1']) assert.equal(await waiting(db, id), false, `deadline ${id}`);
    await db.exec(`update platform_notices set deadline = null, first_seen = now() - interval '25 hours'`);
    for (const id of ['ext/1', 'ext/2', 'school/1']) assert.equal(await waiting(db, id), false, `old ${id}`);
  } finally { await db.close(); }
});

test('notice_push_ready holds a waiting new_notice and releases it when the AI work is done', async () => {
  const db = await setup();
  try {
    await db.exec(`insert into user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
      values ('${A}','https://fcm.googleapis.com/fcm/send/test','${'A'.repeat(87)}','${'A'.repeat(22)}',now()-interval '2 days')`);
    await gemini(db);
    await addNotice(db, 'school/1', 'school', '학교 공지', 5);
    await db.exec(`update platform_notices set posted_on = (first_seen at time zone 'Asia/Seoul')::date`);
    const ready = async () => {
      await db.exec('set role service_role');
      const r = (await db.query(`select notice_id from public.list_notice_push_candidates(50)`)).rows.map((x) => x.notice_id);
      await db.exec('reset role');
      return r;
    };
    assert.deepEqual(await ready(), []);
    await judged(db, 'school/1');
    assert.deepEqual(await ready(), ['school/1']);
  } finally { await db.close(); }
});
