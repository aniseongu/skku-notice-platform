// 링커리어 본문 비공개: 로그인·비로그인은 어떤 경로로도 본문·그림 글자를 받지 못하고, 워커(service_role)는 지금처럼 읽는다.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { installStorageFixture } from './storage-fixture.mjs';

const A = '00000000-0000-0000-0000-000000000001';
const DIR = new URL('../../supabase/migrations/', import.meta.url);
const REVOKE = '20261226200000_notice_body_column_revoke.sql';
const SECRET = /PRIVBODY|PRIVHTML|PRIVOCR|PRIVTRANS|PRIVTAIL|priv-image|priv-file/;
const sha = (c) => c.repeat(64);

async function database() {
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb,
      raw_app_meta_data jsonb, created_at timestamptz default now(), last_sign_in_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create function auth.role() returns text language sql stable as $$ select current_user::text $$;
    create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
    grant usage on schema auth to anon, authenticated, service_role;
    insert into auth.users(id) values ('${A}');`);
  await installStorageFixture(db);
  const names = (await readdir(DIR)).filter((n) => n.endsWith('.sql')).sort();
  for (const name of names) if (name !== REVOKE) await db.exec(await readFile(new URL(name, DIR), 'utf8'));
  await db.exec(`
    insert into platform_sources(id,name,url,external,last_success_at) values
      ('cse-notice','학교','https://www.skku.edu/a',false,now()),
      ('skku-career-intern','성대 인턴','https://www.skku.edu/b',true,now()),
      ('linkareer-intern','링커리어','https://linkareer.com/list',true,now())
    on conflict (id) do update set external = excluded.external;
    insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,fetched_at,deadline,body,body_html,images,attachments) values
      ('linkareer-intern/1','linkareer-intern','1','백엔드 인턴 모집','https://linkareer.com/activity/1',current_date,now(),now(),now()+interval '20 days',
        'PRIVBODY 파이썬 서버를 개발합니다. 근무 기간은 2027-01-04 ~ 2027-02-26 입니다','<p>PRIVHTML</p>','["https://media.linkareer.com/priv-image.png"]','[{"name":"priv-file.pdf","url":"https://linkareer.com/priv-file.pdf"}]'),
      ('skku-career-intern/2','skku-career-intern','2','교내 추천 인턴 모집 안내','https://www.skku.edu/2',current_date,now(),now(),now()+interval '20 days',
        'OPENBODY 교내 인턴 본문','<p>OPENHTML</p>','["https://www.skku.edu/open.png"]','[{"name":"open.pdf","url":"https://www.skku.edu/open.pdf"}]'),
      ('cse-notice/3','cse-notice','3','학과 인턴십 모집 안내','https://www.skku.edu/3',current_date,now(),now(),now()+interval '20 days',
        'OPENSCHOOL 학과 본문','<p>OPENSCHOOL</p>','[]','[]');
    insert into platform_ocr_cache(content_sha256,engine_version,extracted_text) values ('${sha('a')}','t','PRIVOCR 그림 속 글자'), ('${sha('b')}','t','OPENOCR 그림 속 글자');
    insert into platform_notice_images(notice_id,image_url,content_sha256,engine_version,status) values
      ('linkareer-intern/1','https://media.linkareer.com/priv-image.png','${sha('a')}','t','ready'),
      ('skku-career-intern/2','https://www.skku.edu/open.png','${sha('b')}','t','ready');
    insert into user_source_subscriptions(user_id,source_id) values ('${A}','linkareer-intern'), ('${A}','skku-career-intern'), ('${A}','cse-notice');
    insert into user_preferences(user_id,keywords) values ('${A}','{파이썬,그림,백엔드}') on conflict (user_id) do update set keywords = excluded.keywords;
    insert into user_profiles(user_id, programs, admission_year, onboarded_at) values ('${A}',
      '[{"college":"소프트웨어융합대학","department":"소프트웨어학과"}]', 2023, now());
    insert into user_byok_keys(user_id, ciphertext, key_hint) values ('${A}','${'c'.repeat(64)}','hint');
    insert into user_notice_translations(user_id,notice_id,title,body,model) values ('${A}','linkareer-intern/1','번역 제목','PRIVTRANS','m'),
      ('${A}','cse-notice/3','학교 번역','OPENTRANS','m');
    delete from user_notice_translations where false;
  `);
  return db;
}

const applyRevoke = async (db) => db.exec(await readFile(new URL(REVOKE, DIR), 'utf8'));
const as = async (db, role) => db.exec(`reset role; set request.jwt.claim.sub = '${role === 'authenticated' ? A : ''}'; set role ${role};`);
const rows = async (db, sql) => (await db.query(sql)).rows;

/** 지금 역할이 읽을 수 있는 모든 표·뷰의 읽을 수 있는 모든 열. */
async function sweep(db, role) {
  await db.exec('reset role');
  const columns = await rows(db, `select c.relname as t, string_agg(quote_ident(a.attname), ',') as cols
    from pg_class c join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where c.relkind in ('r','v','m','p') and has_column_privilege('${role}', c.oid, a.attnum, 'select') group by c.relname`);
  await as(db, role);
  const out = {};
  for (const { t, cols } of columns) {
    try { out[t] = await rows(db, `select ${cols} from public.${t}`); } catch (error) { out[t] = String(error.message); }
  }
  return out;
}

const RPCS = [
  `select * from get_public_notice('linkareer-intern/1')`,
  'select get_public_sitemap(0)',
  'select * from get_public_notice_feed()',
];
const SIGNED_RPCS = [...RPCS, `select * from get_notice_body('linkareer-intern/1')`, 'select * from my_notice_interests()', 'select * from notice_feed_signature()'];

test('signed-in and anonymous readers never receive a private body, image, attachment or OCR text', async () => {
  const db = await database();
  try {
    await applyRevoke(db);
    // 판정·요약·졸업요건 행이 본문을 길게 옮겨도 뒤쪽 표지는 남지 않는다.
    const long = `${'긴 업무 설명 '.repeat(8)}PRIVTAIL`;
    await db.query(`update platform_notices set body = body || ' ' || $1 where id = 'linkareer-intern/1'`, [long]);
    // 본문이 바뀌면 번역이 지워지므로 다시 넣는다.
    await db.query(`insert into user_notice_translations(user_id,notice_id,title,body,model) values ($1,'linkareer-intern/1','번역 제목','PRIVTRANS','m')`, [A]);
    await db.query(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,summary,model) values ($1,'linkareer-intern/1','relevant',$2,$2,'m')`, [A, long]);
    await db.query(`insert into user_notice_summaries(user_id,notice_id,summary,model) values ($1,'linkareer-intern/1',$2,'m')`, [A, long]);
    await db.query(`insert into user_notice_graduation_assessments(user_id,notice_id,status,facts) values ($1,'linkareer-intern/1','READY',$2)
      on conflict (user_id,notice_id) do update set status = 'READY', facts = excluded.facts`,
      [A, JSON.stringify({ tasks: [long], evidence: [{ field: 'tasks', quote: long }] })]);
    for (const role of ['authenticated', 'anon']) {
      const tables = await sweep(db, role);
      assert.doesNotMatch(JSON.stringify(tables), SECRET, `${role} tables`);
      for (const sql of role === 'anon' ? RPCS : SIGNED_RPCS) assert.doesNotMatch(JSON.stringify(await rows(db, sql)), SECRET, `${role} ${sql}`);
      // 열을 고르거나 거르는 데 써서 떠보는 것도 막힌다.
      for (const sql of [`select body from platform_notices`, `select id from platform_notices where body like '%PRIV%'`,
        `select id from platform_notices order by body_html`, `select to_jsonb(n) from platform_notices n`,
        `select id from platform_notices where images @> '["https://media.linkareer.com/priv-image.png"]'`])
        await assert.rejects(rows(db, sql), /permission denied/, `${role}: ${sql}`);
      for (const sql of [`select * from list_byok_pending('${A}',6)`, `select * from notice_text_for_summary('linkareer-intern/1')`, 'select purge_expired_data()'])
        await assert.rejects(rows(db, sql), /permission denied/, `${role}: ${sql}`);
    }
    await as(db, 'anon');
    await assert.rejects(rows(db, `select * from get_notice_body('linkareer-intern/1')`), /permission denied/);
    await as(db, 'authenticated');
    assert.deepEqual(await rows(db, `select body, body_html, images, attachments, body_private from get_notice_body('linkareer-intern/1')`),
      [{ body: null, body_html: null, images: [], attachments: [], body_private: true }]);
    // 키워드는 제목에서만 찾는다(본문·그림 글자를 떠볼 수 없다).
    assert.deepEqual((await rows(db, `select words from my_notice_interests() where notice_id = 'linkareer-intern/1'`)), [{ words: ['백엔드'] }]);
    // 화면이 쓰는 목록 열과 서명은 그대로 읽힌다.
    assert.equal((await rows(db, `select id,source_id,article_no,title,category,url,posted_on,pinned,deadline,first_seen,changed_at,change_kind,previous_title,dup_key,dup_text_key,expires_at from platform_notices`)).length, 3);
    assert.deepEqual(await rows(db, `select notice_id, title, body from user_notice_translations where notice_id = 'linkareer-intern/1'`),
      [{ notice_id: 'linkareer-intern/1', title: '번역 제목', body: null }]);
    await db.exec('reset role');
    // 새로 저장하는 번역도 제목만 남는다.
    await db.exec(`update user_notice_translations set body = 'PRIVTRANS 2' where notice_id = 'linkareer-intern/1'`);
    assert.equal((await rows(db, `select body from user_notice_translations where notice_id = 'linkareer-intern/1'`))[0].body, null);
  } finally { await db.close(); }
});

test('school sources keep the body, images, attachments, OCR text, share link, sitemap and feed', async () => {
  const db = await database();
  try {
    await applyRevoke(db);
    await as(db, 'authenticated');
    for (const [id, word] of [['skku-career-intern/2', 'OPENBODY'], ['cse-notice/3', 'OPENSCHOOL']]) {
      const [body] = await rows(db, `select * from get_notice_body('${id}')`);
      assert.match(body.body, new RegExp(word));
      assert.equal(body.body_private, false);
    }
    assert.match(JSON.stringify(await rows(db, `select * from get_notice_body('skku-career-intern/2')`)), /open\.png.*open\.pdf/);
    assert.match(JSON.stringify(await rows(db, 'select extracted_text from platform_ocr_cache')), /OPENOCR/);
    assert.equal((await rows(db, 'select 1 from platform_notice_images')).length, 1);
    assert.equal((await rows(db, `select body from user_notice_translations where notice_id = 'cse-notice/3'`))[0].body, 'OPENTRANS');
    await as(db, 'anon');
    const [shared] = await rows(db, `select * from get_public_notice('skku-career-intern/2')`);
    assert.match(shared.body, /OPENBODY/);
    assert.equal(shared.attachments.length, 1);
    const [priv] = await rows(db, `select * from get_public_notice('linkareer-intern/1')`);
    assert.deepEqual([priv.title, priv.body, priv.body_html, priv.attachments, priv.body_private], ['백엔드 인턴 모집', null, null, [], true]);
    const listed = JSON.stringify([await rows(db, 'select get_public_sitemap(0)'), await rows(db, 'select * from get_public_notice_feed()')]);
    assert.doesNotMatch(listed, /linkareer-intern/);
    assert.match(listed, /skku-career-intern\/2/);
    assert.match(listed, /cse-notice\/3/);
  } finally { await db.close(); }
});

test('worker queues and the summary input still carry the private body and picture text', async () => {
  const db = await database();
  try {
    await applyRevoke(db);
    await db.exec(`insert into user_notice_graduation_assessments(user_id,notice_id,status) values ('${A}','linkareer-intern/1','PENDING') on conflict do nothing;
      update platform_notices set body = 'PRIVBODY We build Python servers for students across the whole winter term.' where id = 'linkareer-intern/1';
      delete from user_notice_translations; set role service_role;`);
    for (const sql of [
      `select body from list_byok_pending('${A}',6) where notice_id = 'linkareer-intern/1'`,
      `select body from list_graduation_requests(10, '{}') where notice_id = 'linkareer-intern/1'`,
      `select body from notice_text_for_summary('linkareer-intern/1')`,
    ]) {
      const [row] = await rows(db, sql);
      assert.match(row?.body ?? '', /PRIVBODY[\s\S]*PRIVOCR/, sql);
    }
    assert.match((await rows(db, `select body from platform_notices where id = 'linkareer-intern/1'`))[0].body, /PRIVBODY/);
  } finally { await db.close(); }
});

test('quoted evidence of a private posting is stored short', async () => {
  const db = await database();
  try {
    const long = `PRIV ${'가'.repeat(200)}`;
    const facts = JSON.stringify({ tasks: [long], evidence: [{ field: 'tasks', quote: long }], organization_name: '회사' });
    await db.exec(`insert into user_notice_graduation_assessments(user_id,notice_id,status,facts) values
      ('${A}','linkareer-intern/1','READY','${facts}'), ('${A}','cse-notice/3','READY','${facts}')
      on conflict (user_id,notice_id) do update set facts = excluded.facts, status = excluded.status`);
    const stored = Object.fromEntries((await rows(db, 'select notice_id, facts from user_notice_graduation_assessments')).map((r) => [r.notice_id, r.facts]));
    assert.equal(stored['linkareer-intern/1'].evidence[0].quote.length, 40);
    assert.equal(stored['linkareer-intern/1'].tasks[0].length, 40);
    assert.equal(stored['cse-notice/3'].evidence[0].quote, long);
  } finally { await db.close(); }
});

test('closed private postings lose body, pictures and OCR text without rejudging or change alerts', async () => {
  const db = await database();
  try {
    await db.exec(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${A}','linkareer-intern/1','relevant','r','m');
      insert into user_notice_graduation_assessments(user_id,notice_id,status,assessed_at) values ('${A}','linkareer-intern/1','READY',now() - interval '1 day')
        on conflict (user_id,notice_id) do update set status = 'READY', assessed_at = excluded.assessed_at;
      update platform_notices set deadline = now() - interval '1 day' where id in ('linkareer-intern/1','cse-notice/3');`);
    const before = (await rows(db, `select fetched_at, changed_at, dup_key, dup_text_key from platform_notices where id = 'linkareer-intern/1'`))[0];
    await db.exec('set role service_role');
    const [{ purge_expired_data: result }] = await rows(db, 'select purge_expired_data()');
    assert.equal(result.private_bodies, 1);
    const [after] = await rows(db, `select * from platform_notices where id = 'linkareer-intern/1'`);
    assert.deepEqual([after.body, after.body_html, after.images, after.attachments], [null, null, [], []]);
    assert.deepEqual({ fetched_at: after.fetched_at, changed_at: after.changed_at, dup_key: after.dup_key, dup_text_key: after.dup_text_key }, before);
    assert.equal((await rows(db, `select 1 from platform_ocr_cache where content_sha256 = '${sha('a')}'`)).length, 0);
    assert.equal((await rows(db, `select 1 from platform_notice_images where notice_id = 'linkareer-intern/1'`)).length, 0);
    assert.equal((await rows(db, `select 1 from user_notice_judgments where notice_id = 'linkareer-intern/1'`)).length, 1);
    assert.equal((await rows(db, `select title from user_notice_translations where notice_id = 'linkareer-intern/1'`))[0].title, '번역 제목');
    // 학교 공지는 마감이 지나도 그대로다.
    assert.match((await rows(db, `select body from platform_notices where id = 'cse-notice/3'`))[0].body, /OPENSCHOOL/);
    // 다시 판정하지 않고, 다시 받을 글에도 들어가지 않는다.
    await db.exec(`update user_notice_graduation_assessments set status = 'PENDING' where notice_id = 'linkareer-intern/1'`);
    assert.equal((await rows(db, `select status from user_notice_graduation_assessments where notice_id = 'linkareer-intern/1'`))[0].status, 'READY');
    assert.equal((await rows(db, `select 1 from platform_notices where source_id = 'linkareer-intern' and fetched_at is null`)).length, 0);
    assert.equal((await rows(db, 'select purge_expired_data()'))[0].purge_expired_data.private_bodies, 0);
  } finally { await db.close(); }
});

test('keyword alerts and reminders never match the body or picture text of a private posting', async () => {
  const db = await database();
  try {
    await db.exec('set role service_role');
    const words = async (id, list) => (await rows(db, `select notice_matched_words(n.id, n.title, n.body, '${list}') as w from platform_notices n where n.id = '${id}'`))[0].w;
    assert.deepEqual(await words('linkareer-intern/1', '{파이썬,그림,백엔드}'), ['백엔드']);
    assert.deepEqual(await words('skku-career-intern/2', '{OPENBODY,OPENOCR}'), ['OPENBODY', 'OPENOCR']);
    await db.exec(`reset role; insert into user_push_subscriptions(user_id,endpoint,p256dh,auth_secret,created_at)
        values ('${A}','https://fcm.googleapis.com/fixture','${'a'.repeat(87)}','${'b'.repeat(22)}', now() - interval '1 day');
      insert into user_byok_keys(user_id,ciphertext,key_hint,created_at) values ('${A}','${'c'.repeat(64)}','hint', now() - interval '1 day') on conflict (user_id) do nothing;
      update user_byok_keys set created_at = now() - interval '1 day' where user_id = '${A}';
      insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${A}','linkareer-intern/1','relevant','짧은 이유','m') on conflict do nothing;
      insert into user_notice_states(user_id,notice_id,is_saved) values ('${A}','linkareer-intern/1',true);
      update platform_notices set first_seen = now() where id = 'linkareer-intern/1';
      set role service_role;`);
    await db.exec('reset role');   // 뷰는 definer 함수로만 읽는다. 내용은 소유자로 확인한다.
    const eligible = await rows(db, `select matched_words, ai_reason from notice_push_eligible where notice_id = 'linkareer-intern/1'`);
    assert.ok(eligible.length > 0, '판정이 맞은 비공개 새 공고 알림은 그대로 간다');
    assert.ok(eligible.every((r) => !/파이썬|그림|PRIV/.test(JSON.stringify(r))), JSON.stringify(eligible));
    const reminders = await rows(db, 'select * from saved_deadline_push_eligible');
    assert.doesNotMatch(JSON.stringify(reminders), /파이썬|그림|PRIVBODY|PRIVOCR/);
  } finally { await db.close(); }
});

test('the rest state of a refused source is written by the worker only', async () => {
  const db = await database();
  try {
    await db.exec('set role service_role');
    await db.exec(`insert into platform_source_rest(source_id, blocked_until) values ('linkareer-intern', now())
      on conflict (source_id) do update set blocked_until = null`);
    assert.equal((await rows(db, 'select 1 from platform_source_rest')).length, 1);
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`reset role; set role ${role}`);
      await assert.rejects(db.query('select * from platform_source_rest'), /permission denied/);
      await assert.rejects(db.query('update platform_source_rest set blocked_until = null'), /permission denied/);
    }
  } finally { await db.close(); }
});

test('the admin status keeps refused and resting boards apart', async () => {
  const db = await database();
  await db.exec('set role service_role');
  await db.query("select public.admin_record_ops_run('crawl', now() - interval '1 minute', now(), $1::jsonb)",
    [JSON.stringify({ board_failures: { 'linkareer-intern': 'BlockedError', 'other-board': 'RestingError' } })]);
  await db.exec('reset role');
  const [row] = (await db.query('select board_failures from public.admin_ops_run_events')).rows;
  assert.deepEqual(row.board_failures, { 'linkareer-intern': 'BlockedError', 'other-board': 'RestingError' });
  await db.close();
});

const ENGLISH = 'We build Python servers for students across the whole winter term and you will join us.';
const pendingTranslations = async (db) => Object.fromEntries((await rows(db,
  `select notice_id, body from list_byok_pending_translation('${A}',3)`)).map((r) => [r.notice_id, r.body]));
// 판정·졸업요건이 끝난 상태에서 남는 대기는 번역뿐이다.
const waiting = async (db, id) => [
  (await rows(db, `select notice_ai_waiting('${A}','${id}') as w`))[0].w,
  (await rows(db, `select 1 from notice_ai_waiting_pairs(array['${A}'::uuid], array['${id}'])`)).length === 1,
];
const judged = (db, id) => db.exec(`
  insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${A}','${id}','relevant','r','m');
  insert into user_notice_graduation_assessments(user_id,notice_id,status,assessed_at) values ('${A}','${id}','READY',now())
    on conflict (user_id,notice_id) do update set status = 'READY', assessed_at = now();`);

test('a private posting is translated by its title only, and waits only when the title needs it', async () => {
  const db = await database();
  try {
    await db.exec(`delete from user_notice_translations;
      update platform_notices set title = 'Backend engineering internship program', body = '${ENGLISH}'
        where id in ('linkareer-intern/1','cse-notice/3');
      update platform_notices set body = '${ENGLISH}' where id = 'skku-career-intern/2';`);
    await judged(db, 'linkareer-intern/1');
    await db.exec('set role service_role');
    const queued = await pendingTranslations(db);
    assert.equal(queued['linkareer-intern/1'], '');
    assert.equal(queued['cse-notice/3'], ENGLISH);
    assert.deepEqual(await waiting(db, 'linkareer-intern/1'), [true, true]);
    // 제목이 한국어면 본문이 영어여도 번역하지도, 기다리지도 않는다.
    await db.exec(`reset role; update platform_notices set title = '백엔드 인턴 모집' where id = 'linkareer-intern/1'`);
    await judged(db, 'linkareer-intern/1').catch(() => {});
    await db.exec('set role service_role');
    assert.equal((await rows(db, `select is_english from platform_notices where id = 'linkareer-intern/1'`))[0].is_english, false);
    assert.equal('linkareer-intern/1' in (await pendingTranslations(db)), false);
  } finally { await db.close(); }
});

test('purging a closed posting never puts it into the translation queue', async () => {
  const db = await database();
  try {
    await db.exec(`delete from user_notice_translations;
      update platform_notices set title = 'Backend engineering internship program', deadline = now() - interval '1 day'
        where id = 'linkareer-intern/1';`);
    await db.exec('set role service_role');
    assert.equal('linkareer-intern/1' in (await pendingTranslations(db)), false);
    await db.query('select purge_expired_data()');
    // 본문이 사라지면 영어 글로 바뀌어 보이지만 대기열에는 넣지 않는다.
    assert.equal((await rows(db, `select is_english from platform_notices where id = 'linkareer-intern/1'`))[0].is_english, true);
    assert.equal('linkareer-intern/1' in (await pendingTranslations(db)), false);
  } finally { await db.close(); }
});

const closeAndPurge = async (db) => {
  await db.exec(`update platform_notices set deadline = now() - interval '1 day' where id = 'linkareer-intern/1'; set role service_role;`);
  await db.query('select purge_expired_data()');
  await db.exec('reset role');
};
const gradRow = async (db) => (await rows(db, `select status, facts, assessed_at, updated_at from user_notice_graduation_assessments
  where notice_id = 'linkareer-intern/1'`))[0];
const readyRow = (db, status) => db.exec(`insert into user_notice_graduation_assessments(user_id,notice_id,status,facts,assessed_at)
  values ('${A}','linkareer-intern/1','${status}','{"organization_name":"회사"}', now() - interval '1 day')
  on conflict (user_id,notice_id) do update set status = excluded.status, facts = excluded.facts, assessed_at = excluded.assessed_at`);

test('a purged posting is not requeued and its delta cursor does not move', async () => {
  const db = await database();
  try {
    await readyRow(db, 'READY');
    await closeAndPurge(db);
    const before = await gradRow(db);
    await db.exec(`set role service_role; update user_notice_graduation_assessments set status = 'PENDING' where notice_id = 'linkareer-intern/1'; reset role;`);
    const after = await gradRow(db);
    assert.equal(after.status, 'READY');
    assert.deepEqual(after.updated_at, before.updated_at);
    assert.ok(after.assessed_at > before.assessed_at);
    await db.exec('set role service_role');
    assert.equal((await rows(db, `select requeue_graduation_matching('백엔드') as n`))[0].n, 0);
  } finally { await db.close(); }
});

test('a request still pending at purge time keeps the earlier facts', async () => {
  const db = await database();
  try {
    await readyRow(db, 'PENDING');
    await closeAndPurge(db);
    const row = await gradRow(db);
    assert.equal(row.status, 'READY');
    assert.equal(row.facts.organization_name, '회사');
  } finally { await db.close(); }
});

test('an extended deadline fetches the body again without dropping earlier judgments', async () => {
  const db = await database();
  try {
    await db.exec(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,model) values ('${A}','linkareer-intern/1','relevant','r','m')`);
    await closeAndPurge(db);
    await db.exec('set role service_role');
    const row = async () => (await rows(db, `select fetched_at, body_purged_at from platform_notices where id = 'linkareer-intern/1'`))[0];
    await db.exec(`update platform_notices set deadline = now() - interval '2 days' where id = 'linkareer-intern/1'`);
    assert.notEqual((await row()).fetched_at, null);
    await db.exec(`update platform_notices set deadline = now() + interval '10 days', fetched_at = fetched_at where id = 'linkareer-intern/1'`);
    assert.equal((await row()).fetched_at, null);
    assert.equal((await rows(db, `select 1 from list_byok_pending_translation('${A}',3) where notice_id = 'linkareer-intern/1'`)).length, 0);
    await db.exec(`update platform_notices set body = 'PRIVBODY 다시 받은 본문', fetched_at = now() where id = 'linkareer-intern/1'`);
    assert.equal((await row()).body_purged_at, null);
    assert.equal((await rows(db, `select 1 from user_notice_judgments where notice_id = 'linkareer-intern/1'`)).length, 1);
    // 다시 마감되면 또 지운다.
    await db.exec(`update platform_notices set deadline = now() - interval '1 day' where id = 'linkareer-intern/1'`);
    assert.equal((await rows(db, 'select purge_expired_data()'))[0].purge_expired_data.private_bodies, 1);
  } finally { await db.close(); }
});

test('the purge looks up closed postings through the partial index', async () => {
  const db = await database();
  try {
    await db.exec(`insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,deadline,body_purged_at)
      select 'linkareer-intern/' || (100000 + i), 'linkareer-intern', (100000 + i)::text, 't', 'u', current_date, now(), now() - interval '1 day', now()
      from generate_series(1,3000) i; analyze platform_notices;`);
    const source = (await rows(db, `select prosrc from pg_proc where proname = 'purge_expired_data'`))[0].prosrc;
    const query = source.slice(source.indexOf('select n.id from public.platform_notices n'), source.indexOf(') x;'))
      .replace('greatest(p_limit, 0)', '500');
    const plan = (await rows(db, `explain ${query}`)).map((r) => r['QUERY PLAN']).join('\n');
    assert.match(plan, /platform_notices_unpurged_idx/, plan);
  } finally { await db.close(); }
});

test('a summary or reason that copies a long run of a private body is stored cut', async () => {
  const db = await database();
  try {
    await applyRevoke(db);
    const sentence = '서버 개발 인턴은 팀과 함께 결제 시스템의 장애 대응 절차를 문서로 정리하고 자동화 도구를 만듭니다';
    await db.exec(`update platform_notices set body = 'PRIVBODY ' || E'\\n' || '${sentence}' where id in ('linkareer-intern/1','cse-notice/3')`);
    const copied = `첫 줄은 짧게 다시 썼어요\n업무: ${sentence}\n12월 28일까지 지원해요`;
    await db.exec('set role service_role');
    for (const id of ['linkareer-intern/1', 'cse-notice/3']) {
      await db.query(`insert into user_notice_judgments(user_id,notice_id,verdict,reason,summary,model) values ($1,$2,'relevant',$3,$4,'m')`,
        [A, id, sentence, copied]);
      await db.query(`insert into user_notice_summaries(user_id,notice_id,summary,model) values ($1,$2,$3,'m')`, [A, id, copied]);
    }
    const stored = async (table, id) => (await rows(db, `select * from ${table} where notice_id = '${id}'`))[0];
    for (const table of ['user_notice_judgments', 'user_notice_summaries']) {
      const lines = (await stored(table, 'linkareer-intern/1')).summary.split('\n');
      assert.deepEqual([lines[0], lines[2]], ['첫 줄은 짧게 다시 썼어요', '12월 28일까지 지원해요']);
      assert.ok(lines[1].length <= 40 && lines[1].endsWith('…'), lines[1]);
      assert.equal((await stored(table, 'cse-notice/3')).summary, copied);
    }
    assert.ok((await stored('user_notice_judgments', 'linkareer-intern/1')).reason.length <= 40);
    assert.equal((await stored('user_notice_judgments', 'linkareer-intern/1')).verdict, 'relevant');
    // 기존 행도 읽는 쪽에서 긴 인용이 없다(sweep).
    const swept = await sweep(db, 'authenticated');
    const out = JSON.stringify(swept);
    assert.equal(out.split(sentence).length - 1, 3, '학교 공지의 요약 2개와 이유 1개만 남는다');
  } finally { await db.close(); }
});
