import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const boundary = '00000000-0000-0000-0000-000000000001';
const returning = '00000000-0000-0000-0000-000000000002';
const device = '00000000-0000-0000-0000-000000000003';
const neverUsed = '00000000-0000-0000-0000-000000000004';
const dir = new URL('../../supabase/migrations/', import.meta.url);
const migration = '20261206020000_dormant_users.sql';

async function setup(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls; create role stranger;
    create schema auth; create schema extensions;
    create table auth.users(id uuid primary key, last_sign_in_at timestamptz, deleted_at timestamptz);
    create table auth.sessions(
      user_id uuid references auth.users,
      refreshed_at timestamp, updated_at timestamptz, created_at timestamptz
    );
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
  `);
  const files = (await readdir(dir)).filter((name) => name.endsWith('.sql') && name < '20261206000000').sort();
  for (const name of [...files, migration, migration]) {
    await db.exec(await readFile(new URL(name, dir), 'utf8'));
  }
  return db;
}

const snapshot = async (db) => (await db.query('select public.dormant_user_snapshot() as ids')).rows[0].ids.sort();

test('dormant users, queue release and collection resume', async (t) => {
  const db = await setup(t);

  await t.test('the 21-day boundary is active and a device exempts an old account', async () => {
    await db.exec(`
      begin;
      insert into auth.users(id,last_sign_in_at) values
        ('${boundary}',now()-interval '21 days'), ('${returning}',now()-interval '21 days 1 second'),
        ('${device}',now()-interval '90 days'), ('${neverUsed}',null);
      insert into public.user_push_subscriptions(user_id,endpoint,p256dh,auth_secret)
        values ('${device}','https://fcm.googleapis.com/fcm/send/device',repeat('A',87),repeat('A',22));
      set local role service_role;
    `);
    assert.deepEqual(await snapshot(db), [returning, neverUsed]);
    const { rows } = await db.query('select id from public.dormant_user_ids(20) as id order by id');
    assert.deepEqual(rows.map(({ id }) => id), [boundary, returning, neverUsed]);
    await db.exec('commit');
  });

  await t.test('session creation, update and UTC refresh release accounts', async () => {
    await db.exec(`
      begin;
      set local time zone 'Asia/Seoul';
      insert into auth.sessions values
        ('${returning}',null,now()-interval '50 days',now()-interval '30 days'),
        ('${returning}',(now() at time zone 'UTC')-interval '21 days 1 second',null,null),
        ('${neverUsed}',null,null,now()-interval '20 days');
      set local role service_role;
    `);
    assert.ok((await snapshot(db)).includes(returning));
    assert.ok(!(await snapshot(db)).includes(neverUsed));
    await db.exec(`
      reset role;
      update auth.sessions set updated_at=now() where user_id='${returning}' and refreshed_at is null;
      set local role service_role;
    `);
    assert.ok(!(await snapshot(db)).includes(returning));
    await db.exec(`
      reset role;
      update auth.sessions set updated_at=now()-interval '30 days' where user_id='${returning}';
      set local role service_role;
    `);
    assert.ok((await snapshot(db)).includes(returning));
    await db.exec(`
      reset role;
      update auth.sessions set refreshed_at=(now() at time zone 'UTC')-interval '21 days'
        where user_id='${returning}' and refreshed_at is not null;
      set local role service_role;
    `);
    assert.ok(!(await snapshot(db)).includes(returning));
    await db.exec('rollback');
  });

  await t.test('activity IDs and worker queue functions are service-only', async () => {
    const { rows } = await db.query(`
      select prosecdef, proconfig from pg_proc where oid = 'public.dormant_user_ids(integer)'::regprocedure
    `);
    assert.deepEqual(rows, [{ prosecdef: true, proconfig: ['search_path=""'] }]);
    for (const role of ['anon', 'authenticated', 'stranger']) {
      await db.exec(`set role ${role}`);
      try {
        await assert.rejects(db.query('select * from public.dormant_user_ids()'), { code: '42501' });
        await assert.rejects(db.query('select public.dormant_user_snapshot()'), { code: '42501' });
        await assert.rejects(db.query("select public.enqueue_graduation_assessments(1, '{}'::uuid[])"), { code: '42501' });
      } finally {
        await db.exec('reset role');
      }
    }
  });

  await t.test('resumed accounts follow the existing graduation, external and translation queues', async () => {
    await db.exec(`
      insert into public.platform_sources(id,name,url,external) values ('ext','인턴','https://jasoseol.com/list',true);
      insert into public.user_profiles(user_id,onboarded_at,university_3p_internship_selected)
        values ('${returning}',now(),true), ('${device}',now(),true);
      insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,deadline,body,fetched_at)
        select 'ext/'||id,'ext',id,title,'https://jasoseol.com/notice/'||id,current_date-age,now()-make_interval(days=>age),
               case when id='3' then now()-interval '1 hour' end, title || ' details and qualifications',now()
        from (values ('1','Software Engineering Internship',1), ('2','Product Design Work Placement',9),
                     ('3','Data Analysis Program Opening',2), ('4','Hardware Engineering Internship',3),
                     ('5','Project Management Internship',15), ('6','Finance Training Opportunities',31),
                     ('7','Research Assistant Opportunity',29)) n(id,title,age);
      insert into public.user_byok_keys(user_id,ciphertext,key_hint,model)
        values ('${returning}',repeat('x',60),'abcd','gemini-2.5-flash'),
               ('${device}',repeat('x',60),'abcd','gemini-2.5-flash');
      insert into public.user_notice_graduation_assessments(user_id,notice_id,status,ruleset_version,assessed_at)
        values ('${returning}','ext/1','PENDING',null,null),
               ('${returning}','ext/2','PENDING',null,null),
               ('${returning}','ext/3','PENDING',null,null),
               ('${returning}','ext/4','READY','old',now()-interval '3 days');
      insert into public.user_notice_judgments(user_id,notice_id,verdict,reason,model,summary,created_at)
        values ('${returning}','ext/4','relevant','일치','test','새 요약',now()-interval '1 day');
      set role service_role;
    `);
    const dormant = await snapshot(db);
    assert.ok(dormant.includes(returning));
    const queued = await db.query('select public.enqueue_graduation_assessments(1, $1::uuid[]) as count', [dormant]);
    assert.equal(queued.rows[0].count, 1);
    const requests = (ids, limit = 40) => db.query(
      'select user_id,notice_id from public.list_graduation_requests($1, $2::uuid[])', [limit, ids],
    );
    assert.deepEqual((await requests(dormant, 1)).rows, [{ user_id: device, notice_id: 'ext/1' }]);
    const requeueSummary = (ids) => db.query(
      'select public.requeue_graduation_after_summary(1, $1::uuid[]) as count', [ids],
    );
    assert.equal((await requeueSummary(dormant)).rows[0].count, 0);
    await db.exec(`
      reset role;
      insert into auth.sessions(user_id,refreshed_at) values ('${returning}',now() at time zone 'UTC');
      set role service_role;
    `);
    const resumed = await snapshot(db);
    assert.ok(!resumed.includes(returning));
    assert.equal((await requeueSummary(resumed)).rows[0].count, 1);
    await db.query('select public.enqueue_graduation_assessments(10, $1::uuid[])', [resumed]);
    assert.deepEqual((await requests(resumed)).rows.filter((r) => r.user_id === returning).map((r) => r.notice_id),
      ['ext/1', 'ext/3', 'ext/4', 'ext/2', 'ext/5', 'ext/7']);
    const pending = async (rpc, user) => (await db.query(
      `select notice_id from public.${rpc}($1) order by notice_id`, [user],
    )).rows.map(({ notice_id }) => notice_id);
    assert.deepEqual(await pending('list_byok_pending', returning), ['ext/1', 'ext/2']);
    assert.deepEqual(await pending('list_byok_pending', device), ['ext/1', 'ext/2', 'ext/4']);
    assert.deepEqual(await pending('list_byok_pending_translation', returning), ['ext/1', 'ext/3', 'ext/4']);
    assert.deepEqual(await pending('list_byok_pending_translation', device), ['ext/1', 'ext/3', 'ext/4']);
    await db.exec(`insert into public.user_notice_translations(user_id,notice_id,model,attempts)
      values ('${returning}','ext/1','test',2), ('${returning}','ext/3','test',2), ('${returning}','ext/4','test',2)`);
    assert.deepEqual(await pending('list_byok_pending_translation', returning), ['ext/2', 'ext/5', 'ext/7']);
    await db.exec('reset role');
  });

  await t.test('school keeps its existing backlog window and result copying skips dormant users', async () => {
    await db.exec(`
      insert into public.platform_sources(id,name,url) values ('school','학교','https://www.skku.edu/board');
      insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen,fetched_at)
        select 'school/'||id,'school',id,title,'https://www.skku.edu/board/'||id,
               current_date-age,now()-make_interval(days=>age),now()
        from (values ('1','학교 행사 안내',1), ('2','지난 학교 안내',9), ('3','학교 인턴십 안내',2),
                     ('4','전월 학교 행사',29), ('5','지난달 행사 안내',31)) n(id,title,age);
      insert into public.user_source_subscriptions(user_id,source_id) values ('${device}','school'), ('${neverUsed}','school');
      update public.platform_notices set dup_key='copy-test' where id in ('ext/1','school/3');
      insert into public.user_notice_judgments(user_id,notice_id,verdict,reason,model)
        values ('${device}','ext/1','relevant','일치','test'), ('${neverUsed}','ext/1','relevant','일치','test');
      set role service_role;
    `);
    const school = async (user) => (await db.query(
      'select notice_id from public.list_byok_pending_school($1) order by notice_id', [user],
    )).rows.map(({ notice_id }) => notice_id);
    assert.deepEqual(await school(returning), ['school/1', 'school/2', 'school/3', 'school/4']);
    assert.deepEqual(await school(device), ['school/1', 'school/2', 'school/3', 'school/4']);
    const { rows } = await db.query('select public.reuse_duplicate_ai(1, $1::uuid[]) as count', [await snapshot(db)]);
    assert.equal(rows[0].count, 1);
    assert.deepEqual((await db.query(`select user_id from public.user_notice_judgments where notice_id='school/3'`)).rows,
      [{ user_id: device }]);
    await db.exec('reset role');
  });

  await t.test('resumed board uses the existing new_notice guards', async (t) => {
    await db.exec(`
      delete from public.user_byok_keys where user_id='${device}';
      insert into public.platform_sources(id,name,url) values ('resumed','학과','https://www.skku.edu/notice');
      update public.user_push_subscriptions set created_at=now()-interval '2 minutes' where user_id='${device}';
      insert into public.user_source_subscriptions(user_id,source_id,created_at)
        values ('${device}','resumed',now()-interval '1 minute');
      insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
        select 'resumed/'||id,'resumed',id,title,'https://www.skku.edu/notice/'||id,
               (first_seen at time zone 'Asia/Seoul')::date-age,first_seen
        from (values ('1','기존 공지',0,now()-interval '90 seconds'),
                     ('2','4일 전 올라온 공지',4,now()-interval '1 second'),
                     ('3','오늘 올라온 안내',0,now()-interval '1 second')) n(id,title,age,first_seen);
    `);
    const candidates = async () => (await db.query(`
      select notice_id from public.list_notice_push_candidates()
      where user_id=$1 and kind='new_notice' order by notice_id
    `, [device])).rows;
    assert.deepEqual(await candidates(), [{ notice_id: 'resumed/3' }]);

    await t.test('a two-day-old post first collected on resume can be a new_notice candidate', async () => {
      await db.exec(`
        insert into public.platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
          values ('resumed/4','resumed','4','2일 전 올라온 공지','https://www.skku.edu/notice/4',
                  (now() at time zone 'Asia/Seoul')::date-2,now());
      `);
      assert.deepEqual(await candidates(), [{ notice_id: 'resumed/3' }, { notice_id: 'resumed/4' }]);
    });
  });
});
