import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const MIGRATIONS = ['20261107030000_public_notices.sql', '20261107050000_user_notice_states.sql', '20261107051000_notice_state_operations.sql', '20261212200000_read_change_version.sql', '20261213120000_saved_no_stale_revive.sql', '20261213130000_read_no_stale_revive.sql', '20261213140000_offline_replay_guard.sql', '20261213150000_saved_version.sql'];

test('server saved versions reject stale offline intent independently of device clocks', async (t) => {
  const db = new PGlite();
  const a = '00000000-0000-0000-0000-000000000001';
  const b = '00000000-0000-0000-0000-000000000002';
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth to authenticated;
      insert into auth.users values ('${a}'), ('${b}');`);
    for (const name of MIGRATIONS.slice(0, -1)) await db.exec(await readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8'));
    await db.exec(`insert into platform_sources(id,name,url) values ('school','학교','https://www.skku.edu/notice');
      insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
      select 'school/' || n, 'school', n::text, '공지', 'https://www.skku.edu/notice', '2026-11-01', now() from generate_series(1,8) n;
      insert into user_notice_states(user_id,notice_id,read_at,read_rev) values
        ('${a}', 'school/2', '2026-11-01', 5), ('${a}', 'school/8', null, null);`);
    await db.exec(await readFile(new URL(`../../supabase/migrations/${MIGRATIONS.at(-1)}`, import.meta.url), 'utf8'));
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${a}'`);
    const row = async (id) => (await db.query('select is_saved, saved_removed_at, saved_rev, read_at, read_rev, updated_at from user_notice_states where notice_id=$1', [id])).rows[0];
    const rpc = async (id, saved, expected, intent = null) => {
      const r = (await db.query('select public.set_notice_saved_v2($1, $2, $3::timestamptz, $4::bigint) as rev', [id, saved, intent, expected])).rows[0].rev;
      return r === null ? null : Number(r);
    };

    await t.test('inserts return 1; stale save and stale unsave return null without changing the row; latest applies', async () => {
      assert.equal(await rpc('school/1', true, 0), 1);
      assert.equal(await rpc('school/1', false, 1), 2);
      const removed = await row('school/1');
      assert.ok(removed.saved_removed_at);
      assert.equal(await rpc('school/1', true, 1, '2099-01-01'), null);
      assert.deepEqual(await row('school/1'), removed);
      assert.equal(await rpc('school/1', true, 2, '2000-01-01'), 3, 'CAS ignores device time');
      assert.equal((await row('school/1')).saved_removed_at, null);
      const saved = await row('school/1');
      assert.equal(await rpc('school/1', false, 2), null);
      assert.deepEqual(await row('school/1'), saved);
      assert.equal(await rpc('school/1', false, 3), 4);
    });
    await t.test('expected zero accepts unknown old rows, then rejects any versioned row; reads stay unchanged', async () => {
      assert.equal((await row('school/2')).saved_rev, null);
      const before = await row('school/2');
      assert.equal(await rpc('school/2', true, 0), 1);
      assert.equal(await rpc('school/2', false, 0), null);
      const after = await row('school/2');
      assert.deepEqual([after.read_at, after.read_rev], [before.read_at, before.read_rev]);
      assert.equal(await rpc('school/8', false, 0), 1, 'same-state unknown row becomes observed');
    });
    await t.test('omitting expectation is unconditional while legacy intent time still guards old clients', async () => {
      assert.equal(await rpc('school/3', false, null), 1);
      assert.ok((await row('school/3')).saved_removed_at);
      assert.equal(await rpc('school/3', true, null, '2000-01-01'), null);
      assert.equal(Number((await db.query("select set_notice_saved_v2('school/3', true) as rev")).rows[0].rev), 2);
      assert.equal(await rpc('school/3', false, null), 3);
      assert.equal(Number((await db.query("select set_notice_saved_v2('school/3', true, now() - interval '30 seconds') as rev")).rows[0].rev), 4);
    });
    await t.test('same-state repeats preserve the revision and removal timestamp, including legacy writes', async () => {
      assert.equal(await rpc('school/4', true, 0), 1);
      assert.equal(await rpc('school/4', true, 1), 1);
      assert.equal(await rpc('school/4', false, 1), 2);
      const removed = await row('school/4');
      assert.equal(await rpc('school/4', false, 2), 2);
      await db.exec("select set_notice_saved('school/4', false)");
      assert.equal(Number((await row('school/4')).saved_rev), 2);
      assert.deepEqual((await row('school/4')).saved_removed_at, removed.saved_removed_at);
      assert.equal(await rpc('school/4', false, 1), null, 'even stale same-state is rejected');
    });
    await t.test('old name increments revisions but cannot revive a tombstone', async () => {
      await db.exec("select set_notice_saved('school/5', true)");
      assert.equal(Number((await row('school/5')).saved_rev), 1);
      await db.exec("select set_notice_saved('school/5', true)");
      assert.equal(Number((await row('school/5')).saved_rev), 1);
      await db.exec("select set_notice_saved('school/5', false)");
      assert.equal(Number((await row('school/5')).saved_rev), 2);
      await db.exec("select set_notice_saved('school/5', true)");
      assert.equal((await row('school/5')).is_saved, false);
      assert.equal(Number((await row('school/5')).saved_rev), 2);
      assert.equal(await rpc('school/5', true, 1), null);
      assert.equal(await rpc('school/5', true, 2), 3);
      await db.exec("select set_notice_saved('school/6', false)");
      assert.equal(Number((await row('school/6')).saved_rev), 1);
      assert.ok((await row('school/6')).saved_removed_at);
    });
    await t.test('accounts have independent versions and cannot see or update each other', async () => {
      const before = await row('school/1');
      await db.exec(`set request.jwt.claim.sub = '${b}'`);
      assert.equal(await row('school/1'), undefined);
      assert.equal(await rpc('school/1', true, 0), 1);
      assert.equal((await db.query('update user_notice_states set is_saved=true where user_id=$1 returning notice_id', [a])).rows.length, 0);
      assert.equal((await db.query('delete from user_notice_states where user_id=$1 returning notice_id', [a])).rows.length, 0);
      await db.exec(`set request.jwt.claim.sub = '${a}'`);
      assert.deepEqual(await row('school/1'), before);
    });
    await t.test('migration is idempotent and preserves existing rows and versions', async () => {
      const before = await row('school/1');
      await db.exec('reset role');
      await db.exec(await readFile(new URL(`../../supabase/migrations/${MIGRATIONS.at(-1)}`, import.meta.url), 'utf8'));
      await db.exec(`set role authenticated; set request.jwt.claim.sub = '${a}'`);
      assert.deepEqual(await row('school/1'), before);
      assert.equal(await rpc('school/1', true, 4), 5);
    });
    await t.test('permissions, invoker, empty search path, and authentication/null-state checks', async () => {
      for (const name of ['set_notice_saved', 'set_notice_saved_v2']) {
        await assert.rejects(db.exec(`select ${name}('school/7', null)`), /Authentication and saved state are required/);
        await db.exec("set request.jwt.claim.sub = ''");
        await assert.rejects(db.exec(`select ${name}('school/7', true)`), /Authentication and saved state are required/);
        await db.exec(`set request.jwt.claim.sub = '${a}'`);
      }
      await db.exec('reset role');
      for (const sig of ['set_notice_saved(text,boolean)', 'set_notice_saved_v2(text,boolean,timestamptz,bigint)']) {
        const r = (await db.query(`select prosecdef, proconfig, has_function_privilege('anon', '${sig}', 'execute') anon,
          has_function_privilege('authenticated', '${sig}', 'execute') auth from pg_proc where oid='public.${sig}'::regprocedure`)).rows[0];
        assert.deepEqual([r.prosecdef, r.anon, r.auth], [false, false, true]);
        assert.deepEqual(r.proconfig, ['search_path=""']);
      }
      assert.equal((await db.query("select to_regprocedure('public.set_notice_saved_v2(text,boolean,timestamptz)') as old")).rows[0].old, null);
      await db.exec('set role anon');
      await assert.rejects(db.exec("select set_notice_saved_v2('school/7', true)"), /permission denied/);
    });
  } finally { await db.close(); }
});
