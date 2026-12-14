import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

// 알림 종류별 끄고 켜기: 성균관대 공지(school) / 현장실습(coop) / 인턴 공고(intern).
// 종류 분류는 웹 notice-scope.ts의 kindOf와 같다: coop → 현장실습, external → 인턴 공고, 그 밖 → 성균관대 공지.
const [A, B] = ['00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002'];
const dir = new URL('../../supabase/migrations/', import.meta.url);

async function setup() {
  const db = new PGlite();
  await installStorageFixture(db);
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated; create schema extensions; insert into auth.users values ('${A}'), ('${B}');`);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, dir), 'utf8'));
  const dev = (u, s) => `insert into user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
    values ('${u}','https://fcm.googleapis.com/fcm/send/${s}','${'A'.repeat(87)}','${'A'.repeat(22)}',now()-interval '2 days');`;
  await db.exec(`insert into platform_sources(id,name,url,external,coop) values
      ('school','학교','https://www.skku.edu/notice',false,false),
      ('career','학교 인턴','https://career.skku.edu/intern',true,false),
      ('ext','링커리어','https://linkareer.com/list',true,false),
      ('coop','현장실습','https://tollgate.skku.edu/x',true,true);
    insert into user_source_subscriptions(user_id,source_id,created_at) values ('${A}','school',now()-interval '2 days'), ('${B}','school',now()-interval '2 days');
    ${dev(A, 'a')} ${dev(B, 'b')}
    insert into user_ai_keys(user_id,provider,ciphertext,key_hint,model,created_at) values
      ('${A}','groq','${'x'.repeat(60)}','abcd','llama-3.1-8b-instant',now()-interval '1 day'), ('${B}','groq','${'x'.repeat(60)}','abcd','llama-3.1-8b-instant',now()-interval '1 day');
    insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,body) values
      ('school/1','school','1','장학 안내','https://www.skku.edu/notice?articleNo=1',current_date,now()-interval '1 hour','본문 글자'),
      ('school/2','school','2','인턴 모집 안내','https://www.skku.edu/notice?articleNo=2',current_date,now()-interval '1 hour','본문 글자'),
      ('career/1','career','1','학교 인턴 공고','https://career.skku.edu/1',current_date,now()-interval '1 hour','본문 글자'),
      ('ext/1','ext','1','외부 인턴','https://linkareer.com/activity/1',current_date,now()-interval '1 hour','본문 글자'),
      ('coop/1','coop','1','현장실습 기관','https://tollgate.skku.edu/1',current_date,now()-interval '1 hour','본문 글자');
    insert into user_notice_judgments(user_id,notice_id,verdict,reason,model)
      select u::uuid, n, 'relevant', '지원할 수 있어요', 'm' from (values ('${A}'),('${B}')) a(u), (values ('school/1'),('school/2'),('career/1'),('ext/1'),('coop/1')) b(n);`);
  const ids = async (user) => {
    await db.exec('set role service_role');
    const r = (await db.query('select notice_id, kind, user_id from public.list_notice_push_candidates(100)')).rows;
    await db.exec('reset role');
    return r.filter((x) => !user || x.user_id === user).map((x) => `${x.kind}:${x.notice_id}`).sort();
  };
  const pref = (u, sets) => db.exec(`insert into user_preferences(user_id) values ('${u}') on conflict do nothing; update user_preferences set ${sets} where user_id='${u}'`);
  return { db, ids, pref };
}

test('notify category columns default to on and need no preference row', async () => {
  const { db, ids } = await setup();
  try {
    const all = ['new_notice:career/1', 'new_notice:ext/1', 'new_notice:school/1', 'new_notice:school/2'];
    assert.deepEqual(await ids(A), all);   // 행이 없어도 켜짐. 현장실습은 예전부터 새 공지 알림 후보가 아니다(20261113140000).
    await db.exec(`insert into user_preferences(user_id) values ('${A}')`);
    assert.deepEqual((await db.query('select notify_school_notices s, notify_coop_notices c, notify_intern_notices i from user_preferences')).rows, [{ s: true, c: true, i: true }]);
    assert.deepEqual(await ids(A), all);
  } finally { await db.close(); }
});

test('each category switch removes only its own kind, for that account only', async () => {
  const { db, ids, pref } = await setup();
  try {
    const school = ['new_notice:school/1', 'new_notice:school/2'], intern = ['new_notice:career/1', 'new_notice:ext/1'];
    await pref(A, 'notify_school_notices=false');
    assert.deepEqual(await ids(A), intern);                                  // 경계: 제목에 '인턴'이 있는 학교 게시판 글(school/2)도 성균관대 공지다
    assert.deepEqual(await ids(B), [...intern, ...school].sort());           // 다른 계정은 그대로
    await pref(A, 'notify_school_notices=true, notify_intern_notices=false');
    assert.deepEqual(await ids(A), []);                                      // 다시 켠 성균관대 공지는 끈 동안 쌓인 글을 보내지 않는다(아래 시험)
    await db.exec(`update platform_notices set first_seen = now() + interval '1 second' where id like 'school/%'`);
    assert.deepEqual(await ids(A), school);                                  // 경계: 학교 인턴 게시판(career, external)은 인턴 공고다
    await pref(A, 'notify_coop_notices=false');
    assert.deepEqual(await ids(A), school);                                  // 현장실습 스위치는 지금 보낼 후보에 영향 없음(현장실습은 후보가 아님)
    await pref(A, 'notify_school_notices=false');
    assert.deepEqual(await ids(A), []);
    await pref(A, 'notify_school_notices=true, notify_intern_notices=true, notify_coop_notices=true');
    assert.equal((await ids(A)).length, 2);                                  // 다시 켠 인턴 공고의 옛 글은 빠지고 켠 뒤의 학교 글 둘만 남는다
  } finally { await db.close(); }
});

test('a coop notice would follow the coop switch (classification by source flags)', async () => {
  const { db, pref } = await setup();
  try {
    await pref(A, 'notify_coop_notices=false');
    const kind = async () => (await db.query(`select n.id, case when s.coop then 'coop' when s.external then 'intern' else 'school' end k
      from platform_notices n join platform_sources s on s.id = n.source_id order by n.id`)).rows.map((r) => `${r.id}=${r.k}`);
    assert.deepEqual(await kind(), ['career/1=intern', 'coop/1=coop', 'ext/1=intern', 'school/1=school', 'school/2=school']);
  } finally { await db.close(); }
});

test('changed (edited) notices follow the switch too', async () => {
  const { db, ids, pref } = await setup();
  try {
    await pref(A, `keywords=array['장학']`);
    await db.exec(`update platform_notices set changed_at = now(), change_kind = '본문' where id='school/1'`);
    assert.ok((await ids(A)).includes('changed:school/1'));
    await pref(A, 'notify_school_notices=false');
    assert.ok(!(await ids(A)).some((x) => x.endsWith('school/1')));
  } finally { await db.close(); }
});

test('quiet-hours staging and the pre-send recheck skip a switched-off kind', async () => {
  const { db, pref } = await setup();
  try {
    await pref(A, `quiet_start=((now()-interval '1 hour') at time zone 'Asia/Seoul')::time, quiet_end=((now()+interval '1 hour') at time zone 'Asia/Seoul')::time, notify_school_notices=false`);
    await pref(B, `quiet_start=((now()-interval '1 hour') at time zone 'Asia/Seoul')::time, quiet_end=((now()+interval '1 hour') at time zone 'Asia/Seoul')::time`);
    await db.exec('set role service_role');
    await db.query('select public.defer_quiet_pushes()');
    const staged = async (u) => (await db.query('select notice_id from public.user_notification_history where user_id=$1 and deferred_at is not null order by 1', [u])).rows.map((r) => r.notice_id);
    await db.exec('reset role');
    assert.deepEqual(await staged(A), ['career/1', 'ext/1']);
    assert.deepEqual(await staged(B), ['career/1', 'ext/1', 'school/1', 'school/2']);
    // 보관된 뒤에 끄면 보내기 직전 재확인(claim_deferred_pushes)에서 빠진다.
    await db.exec(`update user_preferences set quiet_start=null, quiet_end=null; update user_preferences set notify_school_notices=false where user_id='${B}'`);
    await db.exec('set role service_role');
    const claimed = (await db.query('select candidates from public.claim_deferred_pushes(20)')).rows.flatMap((r) => r.candidates.map((c) => `${c.user_id === A ? 'A' : 'B'}:${c.notice_id}`)).sort();
    await db.exec('reset role');
    assert.deepEqual(claimed, ['A:career/1', 'A:ext/1', 'B:career/1', 'B:ext/1']);
  } finally { await db.close(); }
});

test('saved-notice deadline reminders ignore the category switches', async () => {
  const { db, pref } = await setup();
  try {
    await db.exec(`update platform_notices set deadline = now() + interval '1 day' where id in ('school/1','ext/1');
      insert into user_notice_states(user_id,notice_id,is_saved) values ('${A}','school/1',true), ('${A}','ext/1',true);`);
    await pref(A, 'notify_school_notices=false, notify_intern_notices=false, notify_coop_notices=false');
    const n = (await db.query(`select count(*)::int c from saved_deadline_push_eligible where user_id='${A}'`)).rows[0].c;
    assert.equal(n, 2);
  } finally { await db.close(); }
});

test('browser access: own preference row only, columns writable by the owner', async () => {
  const { db, pref } = await setup();
  try {
    await pref(B, 'notify_school_notices=false');
    await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub','${A}',false)`);
    await db.query(`insert into user_preferences(user_id, notify_coop_notices) values ($1,false) on conflict (user_id) do update set notify_coop_notices=false`, [A]);
    assert.deepEqual((await db.query('select user_id, notify_coop_notices c, notify_school_notices s from user_preferences')).rows, [{ user_id: A, c: false, s: true }]);
    await db.exec('reset role');
  } finally { await db.close(); }
});

test('turning a kind back on skips what piled up while it was off (server clock, per kind, per account)', async () => {
  const { db, ids, pref } = await setup();
  try {
    const school = ['new_notice:school/1', 'new_notice:school/2'], intern = ['new_notice:career/1', 'new_notice:ext/1'];
    const since = async (u) => (await db.query(`select notify_school_since s, notify_intern_since i, notify_coop_since c from user_preferences where user_id='${u}'`)).rows[0];
    // 행이 없던 사용자가 처음 저장(insert, 기본 true)하면 since를 기록하지 않는다. 클라이언트가 값을 넣어도 무시한다.
    await db.exec(`insert into user_preferences(user_id, notify_school_since) values ('${A}', now() + interval '1 day')`);
    assert.deepEqual(await since(A), { s: null, i: null, c: null });
    assert.deepEqual(await ids(A), [...intern, ...school].sort());
    // 끔 → 이전 공지가 있는 채로 켬 → 이전 공지는 후보가 아니다. 인턴은 영향 없다.
    await pref(A, 'notify_school_notices=false');
    assert.deepEqual(await since(A), { s: null, i: null, c: null });
    await pref(A, 'notify_school_notices=true');
    assert.ok((await since(A)).s);
    assert.deepEqual(await ids(A), intern);
    // 켠 뒤의 새 공지는 후보다.
    await db.exec(`insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,body)
      values ('school/9','school','9','새 글','https://www.skku.edu/notice?articleNo=9',current_date,now()+interval '1 second','본문 글자');
      insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${A}','school/9','relevant','지원할 수 있어요','m')`);
    assert.deepEqual(await ids(A), [...intern, 'new_notice:school/9'].sort());
    // 수정됨: 켜기 전에 고친 글은 빠지고, 켠 뒤에 고친 글은 후보다.
    await pref(A, `keywords=array['장학','새']`);
    await db.exec(`update platform_notices set changed_at = now() - interval '1 hour', change_kind='본문' where id='school/1'`);
    assert.ok(!(await ids(A)).includes('changed:school/1'));
    await db.exec(`update platform_notices set changed_at = now() + interval '2 seconds' where id='school/1'`);
    assert.ok((await ids(A)).includes('changed:school/1'));
    // 사용자가 since를 직접 지우거나 앞당겨도 바뀌지 않는다.
    await pref(A, `notify_school_since = null`);
    assert.ok((await since(A)).s);
    // 두 번째 끔·켬은 시각을 다시 정한다.
    const first = (await since(A)).s;
    await pref(A, 'notify_school_notices=false');
    await db.exec(`update platform_notices set first_seen = now() + interval '1 second' where id='school/9'`);
    await pref(A, 'notify_school_notices=true');
    const second = (await since(A)).s;
    assert.ok(new Date(second) >= new Date(first));
    // 다른 계정은 영향 없다.
    assert.deepEqual(await since(B), undefined);
    assert.ok((await ids(B)).includes('new_notice:school/1'));
    // 다른 종류의 끔·켬은 그 종류의 시각만 정한다.
    await pref(A, 'notify_intern_notices=false'); await pref(A, 'notify_intern_notices=true');
    const after = await since(A);
    assert.ok(after.i && !after.c);
    assert.deepEqual((await ids(A)).filter((x) => /career|ext/.test(x)), []);
  } finally { await db.close(); }
});
