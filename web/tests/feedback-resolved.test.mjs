import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const [admin, alice, bob, newest, other, older, missing] = Array.from(
  { length: 7 }, (_, i) => `00000000-0000-0000-0000-00000000000${i + 1}`,
);
const migrations = new URL('../../supabase/migrations/', import.meta.url);
const target = '20261206050000_feedback_resolved.sql';
const readMigration = (file) => readFile(new URL(file, migrations), 'utf8');

test('feedback resolution migration', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls; create role visitor;
    create schema auth; create schema extensions;
    create table auth.users(
      id uuid primary key, email text, created_at timestamptz not null default now(),
      last_sign_in_at timestamptz, deleted_at timestamptz
    );
    create table auth.sessions(user_id uuid, refreshed_at timestamp, updated_at timestamptz, created_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    insert into auth.users (id, email) values
      ('${admin}', null), ('${alice}', 'alice@example.test'), ('${bob}', 'bob@example.test');
  `);
  const files = (await readdir(migrations)).filter((name) => name.endsWith('.sql') && name < target).sort();
  for (const file of files) await db.exec(await readMigration(file));
  await db.exec(`
    insert into public.admin_users(user_id) values ('${admin}');
    insert into public.user_feedback(id, user_id, kind, body, reply_email, created_at) values
      ('${newest}', '${alice}', 'bug', 'Latest issue', 'reply@example.test', now() - interval '1 hour'),
      ('${other}', '${bob}', 'idea', 'Another idea', null, now() - interval '2 days'),
      ('${older}', '${alice}', 'question', 'Older question', null, now() - interval '8 days');
  `);

  const as = async (role, sub = '') => {
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [sub]);
    await db.exec(`set role ${role}`);
  };
  const value = async (sql, params) => (await db.query(sql, params)).rows[0].value;
  const list = () => db.query('select * from public.admin_list_feedback()');
  const overview = () => value('select public.admin_overview() as value');
  const resolve = (id, resolved) => value(
    'select public.admin_set_feedback_resolved(p_id => $1, p_resolved => $2) as value', [id, resolved],
  );
  const myFeedback = () => db.query('select * from public.my_feedback()');
  const policy = () => db.query("select * from pg_policies where schemaname = 'public' and tablename = 'user_feedback'");

  const originalPolicy = (await policy()).rows;
  await as('authenticated', admin);
  const originalList = await list();
  const originalOverview = await overview();
  await db.exec('reset role');
  const sql = await readMigration(target);
  await db.exec(sql);

  await t.test('reapplying the migration adds only resolved_at to the existing list result', async () => {
    await as('authenticated', admin);
    const resolvedAt = await resolve(older, true);
    await db.exec('reset role');
    await db.exec(sql);
    await as('authenticated', admin);
    const updated = await list();
    assert.deepEqual(updated.fields.slice(0, -1), originalList.fields);
    assert.deepEqual(updated.fields.at(-1), { name: 'resolved_at', dataTypeID: 1184 });
    assert.deepEqual(updated.rows, originalList.rows.map((row) => ({
      ...row, resolved_at: row.id === older ? resolvedAt : null,
    })));
    assert.deepEqual(await overview(), { ...originalOverview, feedback_open: 2 });
    await resolve(older, false);
  });

  await t.test('RPC grants and administrator checks reject other callers', async () => {
    const signatures = [
      'public.admin_set_feedback_resolved(uuid,boolean)',
      'public.my_feedback(integer)',
      'public.admin_list_feedback()',
      'public.admin_overview()',
    ];
    for (const signature of signatures) {
      const metadata = await db.query(`
        select prosecdef, proconfig,
          has_function_privilege('authenticated', oid, 'execute') as authenticated,
          has_function_privilege('anon', oid, 'execute') as anon,
          has_function_privilege('visitor', oid, 'execute') as visitor
        from pg_proc where oid = $1::regprocedure
      `, [signature]);
      assert.deepEqual(metadata.rows[0], {
        prosecdef: true, proconfig: ['search_path=""'], authenticated: true, anon: false, visitor: false,
      }, signature);
    }
    for (const signature of signatures.slice(0, 2)) {
      assert.equal(await value("select has_function_privilege('service_role', $1, 'execute') as value", [signature]), false);
    }
    await as('anon', admin);
    for (const call of [() => resolve(newest, true), list, overview, myFeedback]) {
      await assert.rejects(call, { code: '42501', message: /permission denied for function/ });
    }
    await as('authenticated', alice);
    for (const call of [() => resolve(newest, true), () => resolve(other, false), list, overview]) {
      await assert.rejects(call, { code: '42501', message: 'admin_only' });
    }
  });

  await t.test('resolving older feedback updates the open count without changing the recent count', async () => {
    await as('authenticated', admin);
    assert.equal(originalOverview.feedback_7d, 2);
    assert.deepEqual(await overview(), { ...originalOverview, feedback_open: 3 });
    await resolve(older, true);
    assert.deepEqual(await overview(), { ...originalOverview, feedback_open: 2 });
    await resolve(older, false);
    const resolvedAt = await resolve(newest, true);
    assert.ok(resolvedAt instanceof Date);
    assert.deepEqual(await resolve(newest, true), resolvedAt);
    assert.deepEqual((await list()).rows.map((row) => [row.id, row.resolved_at]), [
      [newest, resolvedAt], [other, null], [older, null],
    ]);
    assert.deepEqual(await overview(), { ...originalOverview, feedback_7d: 1, feedback_open: 2 });
    await assert.rejects(resolve(newest, null), { code: '22004', message: 'feedback_resolved_required' });
    await assert.rejects(resolve(missing, true), { code: 'P0002', message: 'feedback_not_found' });
    assert.equal(await resolve(newest, false), null);
    assert.equal((await list()).rows[0].resolved_at, null);
    assert.deepEqual(await overview(), { ...originalOverview, feedback_open: 3 });
  });

  await t.test('direct table grants and row security stay in place', async () => {
    assert.deepEqual((await policy()).rows, originalPolicy);
    assert.equal(await value("select relrowsecurity as value from pg_class where oid = 'public.user_feedback'::regclass"), true);
    await as('authenticated', alice);
    await assert.rejects(db.query('select * from public.user_feedback'), { code: '42501' });
    await assert.rejects(db.exec('update public.user_feedback set resolved_at = now()'), { code: '42501' });
    await assert.rejects(db.exec('delete from public.user_feedback'), { code: '42501' });
    await assert.rejects(db.exec(`
      insert into public.user_feedback(kind, body, resolved_at) values ('bug', 'Direct mark', now())
    `), { code: '42501' });
    await db.exec("insert into public.user_feedback(kind, body) values ('bug', 'Ordinary submission')");
    await as('anon');
    await assert.rejects(db.exec("insert into public.user_feedback(kind, body) values ('bug', 'Anonymous')"), { code: '42501' });
  });

  await t.test('my_feedback isolates both accounts, returns status, and clamps the newest-first list', async () => {
    await as('authenticated', admin);
    const resolvedAt = await resolve(newest, true);
    await as('authenticated', alice);
    const own = await myFeedback();
    assert.deepEqual(own.fields.map(({ name }) => name), ['id', 'kind', 'body', 'created_at', 'resolved_at']);
    assert.deepEqual(own.rows.map((row) => [row.body, row.resolved_at]), [
      ['Ordinary submission', null], ['Latest issue', resolvedAt], ['Older question', null],
    ]);
    await as('authenticated', bob);
    assert.deepEqual((await myFeedback()).rows.map(({ id }) => id), [other]);
    await as('authenticated', admin);
    assert.deepEqual((await myFeedback()).rows, []);
    await as('authenticated');
    assert.deepEqual((await myFeedback()).rows, []);

    // 기존 데이터가 제출 한도보다 많아도 읽기는 최대 50건이다.
    await db.exec(`
      reset role;
      alter table public.user_feedback disable trigger user_feedback_limit;
      insert into public.user_feedback (user_id, kind, body, created_at)
      select '${alice}', 'idea', 'Legacy ' || n, now() - interval '9 days' - n * interval '1 day'
      from generate_series(1, 50) n;
      alter table public.user_feedback enable trigger user_feedback_limit;
    `);
    await as('authenticated', alice);
    const readLimit = async (limit) => (await db.query('select * from public.my_feedback(p_limit => $1)', [limit])).rows;
    assert.deepEqual(await readLimit(0), own.rows.slice(0, 1));
    assert.equal((await myFeedback()).rows.length, 20);
    assert.equal((await readLimit(null)).length, 20);
    const capped = await readLimit(1000);
    assert.equal(capped.length, 50);
    assert.deepEqual(capped.slice(0, 3), own.rows);
    assert.equal(capped.at(-1).body, 'Legacy 47');
  });
});
