import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

// 새 공지 알림은 이 사용자의 AI 작업(학교 글 판정, 졸업요건, 영어 번역)이 끝난 뒤에 나간다.
// 대기열이 실제로 처리하는 것만 기다리고, 24시간이 지나면 보낸다(20261129100000_push_after_all_ai.sql).
const user = '00000000-0000-0000-0000-000000000001';
const long = 'x'.repeat(60);

async function setup() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions; insert into auth.users values ('${user}');`);
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  await db.exec(`insert into platform_sources(id,name,url,external) values ('school','학교','https://www.skku.edu/notice',false), ('ext','외부','https://linkareer.com/list',true);
    insert into user_source_subscriptions(user_id,source_id,created_at) values ('${user}','school',now()-interval '2 days');
    insert into user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
      values ('${user}','https://fcm.googleapis.com/fcm/send/test','${'A'.repeat(87)}','${'A'.repeat(22)}',now()-interval '2 days');`);
  return db;
}
const addNotice = (db, id, source, title, hoursAgo, body = '본문 글자') => db.query(
  `insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,body)
   values ($1,$2,split_part($1,'/',2),$3,'https://www.skku.edu/notice?articleNo=1',current_date,now()-($4 || ' hours')::interval,$5)`,
  [id, source, title, String(hoursAgo), body]);
const candidates = async (db) => {
  await db.exec('set role service_role');
  const r = (await db.query('select notice_id, kind from public.list_notice_push_candidates(50)')).rows;
  await db.exec('reset role');
  return r.map((x) => `${x.kind}:${x.notice_id}`).sort();
};
const gemini = (db) => db.exec(`insert into user_byok_keys(user_id,ciphertext,key_hint,model,created_at) values ('${user}','${long}','abcd','gemini-2.5-flash',now()-interval '2 days')`);
const judged = (db, id, verdict = 'relevant') => db.exec(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${user}','${id}','${verdict}','이유예요','m')`);
const profile = (db, extra = '') => db.exec(`insert into user_profiles(user_id,onboarded_at,programs${extra ? ',' + extra.split('=')[0] : ''})
  values ('${user}',now(),'[{"college":"소프트웨어융합대학","department":"소프트웨어학과"}]'::jsonb${extra ? ',' + extra.split('=')[1] : ''})`);

test('school notice waits for the judgment past 3 hours, until 24 hours, then goes', async () => {
  const db = await setup();
  try {
    await addNotice(db, 'school/1', 'school', '학교 공지', 5);
    assert.deepEqual(await candidates(db), ['new_notice:school/1']);   // 키 없음: 기다리지 않는다
    await gemini(db);
    assert.deepEqual(await candidates(db), []);                          // 5시간이어도 판정 전에는 대기
    await judged(db, 'school/1', 'not_relevant');
    assert.deepEqual(await candidates(db), ['new_notice:school/1']);
    await db.exec(`delete from user_notice_judgments; update platform_notices set first_seen = now() - interval '25 hours'`);
    assert.deepEqual(await candidates(db), ['new_notice:school/1']);   // 24시간 뒤에는 판정 없이 보낸다
  } finally { await db.close(); }
});

test('users the judging queue skips are not held: AI off, disabled key', async () => {
  const db = await setup();
  try {
    await addNotice(db, 'school/1', 'school', '학교 공지', 5);
    await gemini(db);
    assert.deepEqual(await candidates(db), []);
    await db.exec(`insert into user_ai_preferences(user_id,ai_enabled) values ('${user}',false)`);
    assert.deepEqual(await candidates(db), ['new_notice:school/1']);   // AI를 꺼 둠
    await db.exec(`update user_ai_preferences set ai_enabled=true`);
    assert.deepEqual(await candidates(db), []);
    await db.exec(`update user_byok_keys set disabled_at = now()`);
    assert.deepEqual(await candidates(db), ['new_notice:school/1']);   // 꺼진 키
    await db.exec(`update user_byok_keys set disabled_at = null;
      insert into user_ai_keys(user_id,provider,ciphertext,key_hint,model,created_at) values ('${user}','groq','${long}','abcd','llama-3.1-8b-instant',now()-interval '2 days')`);
    assert.deepEqual(await candidates(db), []);
  } finally { await db.close(); }
});

test('graduation assessment: no row for a wanted notice, PENDING and READY', async () => {
  const db = await setup();
  try {
    await gemini(db);
    await addNotice(db, 'ext/1', 'ext', '백엔드 인턴', 5);
    await judged(db, 'ext/1');
    assert.deepEqual(await candidates(db), ['new_notice:ext/1']);   // 프로필 없음: 졸업요건 대상 아님
    await profile(db);
    assert.deepEqual(await candidates(db), []);                      // 행이 아직 없지만 곧 요청될 글
    await db.exec(`select public.enqueue_graduation_assessments(10)`);
    assert.deepEqual(await db.query(`select status from user_notice_graduation_assessments`).then((r) => r.rows), [{ status: 'PENDING' }]);
    assert.deepEqual(await candidates(db), []);                      // PENDING
    await db.exec(`update user_notice_graduation_assessments set status='READY'`);
    assert.deepEqual(await candidates(db), ['new_notice:ext/1']);   // READY
  } finally { await db.close(); }
});

test('graduation: users who are not targets are not held', async () => {
  const db = await setup();
  try {
    await gemini(db);
    await addNotice(db, 'ext/1', 'ext', '백엔드 인턴', 5);
    await judged(db, 'ext/1');
    await profile(db, 'dept_internship_done=true');
    await db.exec(`update user_profiles set university_3p_internship_done = true`);
    assert.deepEqual(await candidates(db), ['new_notice:ext/1']);   // 이수 완료
    await db.exec(`update user_profiles set university_3p_internship_done = false, dept_internship_done = false, onboarded_at = null`);
    assert.deepEqual(await candidates(db), ['new_notice:ext/1']);   // 첫 설정 전
    await db.exec(`update user_profiles set onboarded_at = now()`);
    assert.deepEqual(await candidates(db), []);
    await db.exec(`update platform_notices set first_seen = now() - interval '25 hours'`);
    assert.deepEqual(await candidates(db), ['new_notice:ext/1']);   // 24시간 상한
  } finally { await db.close(); }
});

test('English notice waits for its translation for AI users only', async () => {
  const db = await setup();
  try {
    const english = 'Global Internship Program application guide for all students at the university';
    await addNotice(db, 'school/1', 'school', english, 5, english);
    await judged(db, 'school/1');
    assert.deepEqual(await candidates(db), ['new_notice:school/1']);   // 키 없음
    await gemini(db);
    assert.deepEqual(await candidates(db), ['new_notice:school/1']);   // 본문을 아직 못 읽었으면(fetched_at 없음) 번역 대기열도 건너뛴다
    await db.exec(`update platform_notices set fetched_at = now()`);
    assert.deepEqual(await candidates(db), []);
    await db.exec(`insert into user_notice_translations(user_id,notice_id,attempts,model) values ('${user}','school/1',1,'m')`);
    assert.deepEqual(await candidates(db), []);
    await db.exec(`update user_notice_translations set attempts = 2`);
    assert.deepEqual(await candidates(db), ['new_notice:school/1']);   // 두 번 실패하면 더 기다리지 않는다
    await db.exec(`update user_notice_translations set attempts = 0, title = '번역', body = '본문'`);
    assert.deepEqual(await candidates(db), ['new_notice:school/1']);
  } finally { await db.close(); }
});

test('changed notices are not held, and every notice the graduation queue takes is held', async () => {
  const db = await setup();
  try {
    await addNotice(db, 'school/1', 'school', '학교 공지', 5);
    await gemini(db);
    await db.exec(`update platform_notices set changed_at = now() - interval '1 minute', change_kind = '제목';
      insert into user_notice_states(user_id,notice_id,is_saved) values ('${user}','school/1',true)`);
    assert.deepEqual(await candidates(db), ['changed:school/1']);   // 새 공지만 기다린다
    await db.exec(`delete from user_notice_states`);
    for (let i = 2; i <= 4; i += 1) { await addNotice(db, `ext/${i}`, 'ext', `인턴 ${i}`, 5); await judged(db, `ext/${i}`); }
    await profile(db);
    await db.exec(`select public.enqueue_graduation_assessments(10)`);
    const queued = (await db.query(`select notice_id from user_notice_graduation_assessments`)).rows;
    assert.equal(queued.length, 3);
    await db.exec('set role service_role');
    for (const { notice_id } of queued) {
      const [{ done }] = (await db.query('select public.push_ai_done($1, $2) as done', [user, notice_id])).rows;
      assert.equal(done, false, notice_id);
    }
    await db.exec('reset role');
  } finally { await db.close(); }
});

test('a notice whose deadline is within a day is not held for AI', async () => {
  const db = await setup();
  try {
    await addNotice(db, 'school/1', 'school', '마감 임박 공지', 5);
    await addNotice(db, 'school/2', 'school', '마감 여유 공지', 5);
    await db.exec(`update platform_notices set deadline = now() + interval '5 hours' where id = 'school/1';
      update platform_notices set deadline = now() + interval '3 days' where id = 'school/2'`);
    await gemini(db);
    assert.deepEqual(await candidates(db), ['new_notice:school/1']);
  } finally { await db.close(); }
});

test('the recent-only base keeps edits of old posts and drops posts older than 7 days', async () => {
  const db = await setup();
  try {
    await addNotice(db, 'school/1', 'school', '일주일 지난 새 글', 8 * 24);
    await addNotice(db, 'school/2', 'school', '오래된 글이 방금 수정됨', 30 * 24);
    await addNotice(db, 'school/3', 'school', '엿새 된 새 글', 6 * 24);
    // 기기와 구독이 글보다 먼저여야 후보가 된다. 게시일 조건(처음 본 날보다 3일 넘게 앞섬 제외)도 맞춘다.
    await db.exec(`update user_push_subscriptions set created_at = now() - interval '60 days';
      update user_source_subscriptions set created_at = now() - interval '60 days';
      update platform_notices set posted_on = (first_seen at time zone 'Asia/Seoul')::date;
      update platform_notices set changed_at = now() - interval '1 hour', change_kind = '제목' where id = 'school/2';
      insert into user_notice_states(user_id,notice_id,is_saved) values ('${user}','school/2',true)`);
    assert.deepEqual(await candidates(db), ['changed:school/2', 'new_notice:school/3']);
  } finally { await db.close(); }
});
