import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';
import { listStatus } from '../src/graduation-assessment.ts';

// 20261217100000_egress_delta.sql: updated_at 증분 동기화 열·트리거·인덱스, 졸업요건 목록 요약, 판정 채우기 남은 수가 0이 될 수 있는지.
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
    insert into user_byok_keys(user_id,ciphertext,key_hint,model,created_at) values ('${A}','${long}','abcd','gemini-2.5-flash',now()-interval '2 days');`);
  return db;
}
const notice = (db, id, source, hoursAgo, extra = {}) => db.query(
  `insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,body,fetched_at,deadline)
   values ($1,$2,split_part($1,'/',2),$3,'https://www.skku.edu/n?articleNo=1',current_date,now()-($4 || ' hours')::interval,$5,now(),$6)`,
  [id, source, `공지 ${id} 제목이 충분히 길어요`, String(hoursAgo), extra.body ?? '본문 글자'.repeat(20), extra.deadline ?? null]);
const as = (user) => `reset role; set role authenticated; set request.jwt.claim.sub = '${user}'`;
const count = async (db, user) => { await db.exec(as(user)); try { return (await db.query('select public.my_byok_backfill_count() as c')).rows[0].c; } finally { await db.exec('reset role'); } };

test('updated_at moves forward on update (trigger) and the (user, updated_at) indexes exist', async () => {
  const db = await setup();
  try {
    await notice(db, 'school/1', 'school', 5);
    await db.exec(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${A}','school/1','maybe','이유예요','m');
      update user_notice_judgments set updated_at = now() - interval '1 hour'`);
    // 트리거가 직접 지정한 값을 덮고 now()로 맞춘다
    const first = (await db.query(`select updated_at > now() - interval '1 minute' as fresh from user_notice_judgments`)).rows[0];
    assert.equal(first.fresh, true);
    await db.exec(`insert into user_notice_graduation_assessments(user_id,notice_id) values ('${A}','school/1')`);
    await db.exec(`update user_notice_graduation_assessments set status='READY', department='{"status":"LIKELY"}'::jsonb`);
    assert.equal((await db.query(`select updated_at > now() - interval '1 minute' as f from user_notice_graduation_assessments`)).rows[0].f, true);
    const idx = (await db.query(`select indexname from pg_indexes where indexname in ('user_notice_judgments_user_updated_idx','user_notice_graduation_user_updated_idx')`)).rows;
    assert.equal(idx.length, 2);
  } finally { await db.close(); }
});

test('my_graduation_statuses: own rows only, ready rows on full sync, changes (incl. cleared) on delta, same status as the client', async () => {
  const db = await setup();
  try {
    await notice(db, 'ext/1', 'ext', 1); await notice(db, 'ext/2', 'ext', 1); await notice(db, 'ext/3', 'ext', 1);
    const cases = {
      'ext/1': [{ status: 'CONDITIONAL', checks: [{ result: 'pass' }, { result: 'pass' }] }, { status: 'CONDITIONAL', checks: [{ result: 'pass' }, { result: 'unknown' }] }, { start_date: '2026-07-01', end_date: 'x', duration_days: 60 }],
      'ext/2': [{ status: 'CONDITIONAL', checks: [] }, { status: 'NOT_ELIGIBLE', checks: [{ result: 'fail' }] }, null],
    };
    for (const [id, [dept, p3, facts]] of Object.entries(cases)) {
      await db.query(`insert into user_notice_graduation_assessments(user_id,notice_id,status,department,university_3p,facts) values ($1,$2,'READY',$3,$4,$5)`,
        [A, id, JSON.stringify(dept), JSON.stringify(p3), facts ? JSON.stringify(facts) : null]);
    }
    await db.exec(`insert into user_notice_graduation_assessments(user_id,notice_id) values ('${A}','ext/3');
      insert into user_notice_graduation_assessments(user_id,notice_id,status,department) values ('${B}','ext/1','READY','{"status":"LIKELY"}'::jsonb)`);
    await db.exec(as(A));
    const full = (await db.query('select * from public.my_graduation_statuses(null)')).rows;
    assert.deepEqual(full.map((r) => r.notice_id), ['ext/1', 'ext/2'], 'PENDING and other users are not in a full sync');
    for (const r of full) {
      const [dept, p3] = cases[r.notice_id];
      assert.equal(r.dept, listStatus(dept)); assert.equal(r.p3, listStatus(p3));   // 서버 계산 = 클라이언트 표시
    }
    assert.deepEqual([full[0].has_facts, full[0].start_date, full[0].end_date, Number(full[0].duration_days)], [true, '2026-07-01', null, 60]);
    // 변경분: 결과가 사라진(다시 요청한) 행은 ready=false로 온다
    await db.exec(`reset role; alter table user_notice_graduation_assessments disable trigger user_notice_graduation_assessments_touch;
      update user_notice_graduation_assessments set updated_at = now() - interval '2 days' where user_id='${A}';
      alter table user_notice_graduation_assessments enable trigger user_notice_graduation_assessments_touch`);
    await db.exec(`set role service_role; update user_notice_graduation_assessments set status='PENDING' where user_id='${A}' and notice_id='ext/2'; reset role`);
    await db.exec(as(A));
    const delta = (await db.query(`select notice_id, ready from public.my_graduation_statuses(now() - interval '1 hour')`)).rows;
    assert.deepEqual(delta, [{ notice_id: 'ext/2', ready: false }]);
  } finally { await db.close(); }
});

test('my_graduation_statuses and my_byok_backfill_count are not callable by anon', async () => {
  const db = await setup();
  try {
    await db.exec('set role anon');
    await assert.rejects(db.query('select * from public.my_graduation_statuses(null)'), /permission denied/);
    await assert.rejects(db.query('select public.my_byok_backfill_count()'), /permission denied/);
  } finally { await db.close(); }
});

test('backfill count equals what the worker would pick, so it reaches 0 once judged (and ignores stale/out-of-window notices)', async () => {
  const db = await setup();
  try {
    await notice(db, 'school/1', 'school', 5);                                              // 대상
    await notice(db, 'ext/1', 'ext', 5);                                                    // 대상(외부)
    await notice(db, 'school/3', 'school', 24 * 40);                                      // 30일 지나 마감 없음: 워커가 안 고름
    await notice(db, 'ext/4', 'ext', 24 * 20);                                            // 14일 지난 외부: 안 고름
    await notice(db, 'school/5', 'school', 5, { deadline: new Date(Date.now() - 86400000).toISOString() }); // 마감 지남
    // 그림만 있고 OCR이 아직 안 끝난 글은 워커가 기다리므로 세지 않는다(예전 함수는 세어서 영원히 0이 안 됐다)
    await notice(db, 'school/6', 'school', 1, { body: '' });
    await db.exec(`update platform_notices set images = '["https://www.skku.edu/a.png"]'::jsonb where id = 'school/6'`);
    assert.equal(await count(db, A), 2, 'only notices the worker can still pick');
    assert.equal(await count(db, B), 0, 'no key, no work');
    await db.exec(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,model,deadline_checked) values
      ('${A}','school/1','relevant','이유예요','m',true), ('${A}','ext/1','relevant','이유예요','m',true)`);
    assert.equal(await count(db, A), 0, 'zero is reachable');
  } finally { await db.close(); }
});

const workerPending = async (db, user) => {
  await db.exec('reset role; set role service_role');
  const a = (await db.query('select notice_id from public.list_byok_pending($1, 6)', [user])).rows.map((r) => r.notice_id);
  const b = (await db.query('select notice_id from public.list_byok_pending_school($1, 6)', [user])).rows.map((r) => r.notice_id);
  await db.exec('reset role');
  return [...a, ...b].sort();
};

test('backfill count equals the rows the worker functions select, across edge cases (parity)', async () => {
  const db = await setup();
  try {
    const check = async (label) => {
      const expected = await workerPending(db, A);
      assert.equal(await count(db, A), expected.length, `${label}: count must equal worker picks (${expected.join(',')})`);
      return expected;
    };
    assert.deepEqual(await check('empty'), []);
    await notice(db, 'school/1', 'school', 1);                                     // 학교, 본문 있음
    await notice(db, 'school/2', 'school', 7, { body: '' });                       // 본문 없음, 6시간 지남 → 선택
    await notice(db, 'school/3', 'school', 1, { body: '' });                       // 본문 없음 + 그림 대기
    await db.exec(`update platform_notices set images = '["https://www.skku.edu/a.png"]'::jsonb where id = 'school/3'`);
    await notice(db, 'ext/1', 'ext', 2);
    await notice(db, 'ext/2', 'ext', 2, { body: '' });                             // 그림 영구 실패 → 끝난 것으로 봄
    await db.exec(`update platform_notices set images = '["https://linkareer.com/a.png"]'::jsonb where id = 'ext/2'`);
    await check('mixed');
    await db.exec(`insert into platform_notice_images(notice_id,image_url,status,last_attempt_at) values ('ext/2','https://linkareer.com/a.png','failed','9999-12-31')`);
    await check('permanent image failure counts as done');
    await db.exec(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,model,deadline_checked) values ('${A}','school/1','relevant','이유예요','m',false)`);
    await check('judged but deadline unchecked (no deadline) is still picked');
    await db.exec(`update user_notice_judgments set deadline_checked = true`);
    await check('deadline checked');
    await notice(db, 'school/4', 'school', 1, { deadline: new Date(Date.now() + 86400000).toISOString() });
    await check('with future deadline');
  } finally { await db.close(); }
});

test('deleting a judgment or assessment leaves a tombstone the owner can read (and only the owner)', async () => {
  const db = await setup();
  try {
    await notice(db, 'school/1', 'school', 1);
    await db.exec(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${A}','school/1','relevant','이유예요','m'), ('${B}','school/1','relevant','이유예요','m');
      insert into user_notice_graduation_assessments(user_id,notice_id) values ('${A}','school/1')`);
    // 공지 본문이 바뀌면 판정이 지워진다(invalidate_changed_notice_ai) → 모두의 표지가 남는다
    await db.exec(`update platform_notices set title = '바뀐 제목이 충분히 길어요 새 제목' where id = 'school/1'`);
    await db.exec(`delete from user_notice_graduation_assessments where user_id = '${A}'`);
    await db.exec(as(A));
    const mine = (await db.query(`select notice_id, kind from user_notice_ai_tombstones order by kind`)).rows;
    assert.deepEqual(mine, [{ notice_id: 'school/1', kind: 'graduation' }, { notice_id: 'school/1', kind: 'judgment' }]);
    await db.exec(as(B));
    assert.equal((await db.query(`select count(*)::int as c from user_notice_ai_tombstones`)).rows[0].c, 1, 'B sees only own');
    await assert.rejects(db.exec(`insert into user_notice_ai_tombstones(user_id,notice_id,kind) values ('${B}','x','judgment')`), /permission denied/);
    await db.exec('reset role');
    // 3일 지난 표지는 purge_expired_data가 지운다(최근 표지는 남는다)
    await db.exec(`update user_notice_ai_tombstones set deleted_at = now() - interval '4 days' where kind = 'graduation'`);
    await db.exec('set role service_role'); await db.query('select public.purge_expired_data()'); await db.exec('reset role');
    assert.deepEqual((await db.query(`select kind from user_notice_ai_tombstones order by kind`)).rows.map((r) => r.kind), ['judgment', 'judgment']);
  } finally { await db.close(); }
});

test('notice_feed_signature changes on update and delete but not on an identical rewrite', async () => {
  const db = await setup();
  try {
    await notice(db, 'school/1', 'school', 1); await notice(db, 'school/2', 'school', 1);
    const sig = async () => { await db.exec(as(A)); try { return (await db.query('select total::int as t, latest from public.notice_feed_signature()')).rows[0]; } finally { await db.exec('reset role'); } };
    await db.exec('select pg_sleep(0.01)');
    const s0 = await sig();
    await db.exec(`update platform_notices set title = title`);
    assert.equal((await sig()).latest.getTime(), s0.latest.getTime(), 'identical rewrite keeps the signature');
    await db.exec(`select pg_sleep(0.01); update platform_notices set deadline = now() + interval '3 days' where id = 'school/1'`);
    const s1 = await sig();
    assert.ok(s1.latest.getTime() > s0.latest.getTime(), 'a real change moves latest');
    await db.exec(`delete from platform_notices where id = 'school/2'`);
    assert.equal((await sig()).t, s0.t - 1, 'a deletion changes the count');
    await db.exec('set role anon');
    await assert.rejects(db.query('select * from public.notice_feed_signature()'), /permission denied/);
  } finally { await db.close(); }
});

test('account deletion and notice purge cascades leave no tombstones; a recheck-only write keeps the feed signature', async () => {
  const db = await setup();
  try {
    await notice(db, 'school/1', 'school', 1); await notice(db, 'school/2', 'school', 1);
    await db.exec(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${B}','school/1','relevant','이유예요','m'), ('${A}','school/2','relevant','이유예요','m');
      insert into user_notice_graduation_assessments(user_id,notice_id) values ('${B}','school/1')`);
    await db.exec(`delete from auth.users where id = '${B}'`);                    // 계정 삭제 cascade
    await db.exec(`delete from platform_notices where id = 'school/2'`);          // 공지 정리 cascade
    assert.equal((await db.query('select count(*)::int as c from user_notice_ai_tombstones')).rows[0].c, 0, 'no orphan tombstones');
    // 본문 재확인이 쓰는 열만 바뀌어도 목록 서명은 그대로다
    await db.exec('select pg_sleep(0.01)');
    const sig = async () => (await db.query('select latest from (select max(updated_at) as latest from platform_notices) s')).rows[0].latest.getTime();
    const before = await sig();
    await db.exec(`update platform_notices set fetched_at = now() + interval '1 minute' where id = 'school/1'`);
    assert.equal(await sig(), before, 'fetched_at rewrite is not a list change');
    await db.exec('select pg_sleep(0.01)');
    await db.exec(`update platform_notices set title = '제목이 바뀌었어요 충분히 길게' where id = 'school/1'`);
    assert.ok(await sig() > before, 'a list column change moves the signature');
  } finally { await db.close(); }
});
