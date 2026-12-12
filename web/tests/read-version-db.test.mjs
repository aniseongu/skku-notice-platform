import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('server read versions preserve legacy calls, field isolation and RLS', async (t) => {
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
    for (const name of ['20261107030000_public_notices.sql', '20261107050000_user_notice_states.sql', '20261107051000_notice_state_operations.sql']) {
      await db.exec(await readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8'));
    }
    await db.exec(`insert into platform_sources(id,name,url) values ('school','학교','https://www.skku.edu/notice');
      insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
      select 'school/' || n, 'school', n::text, '공지', 'https://www.skku.edu/notice', '2026-11-01', now()
      from generate_series(1,3) n;
      insert into user_notice_states(user_id,notice_id,read_at) values ('${a}','school/1','2026-11-01T00:00:00Z');
      insert into user_notice_states(user_id,notice_id,is_saved) values ('${b}','school/1',true);`);
    const migration = await readFile(new URL('../../supabase/migrations/20261212200000_read_change_version.sql', import.meta.url), 'utf8');
    await db.exec(migration);
    await db.exec(migration);
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${a}'`);
    const state = async (id = 'school/1') => (await db.query('select read_at, read_rev, is_saved from user_notice_states where notice_id=$1', [id])).rows[0];

    await t.test('nullable version leaves legacy rows unchanged and migration can run twice', async () => {
      const row = await state();
      assert.equal(row.read_rev, null);
      assert.equal(new Date(row.read_at).toISOString(), '2026-11-01T00:00:00.000Z');
    });
    await t.test('old two-argument RPC read → unread → read has increasing server versions', async () => {
      await db.exec("select public.set_notice_read('school/1', true)");
      const first = await state();
      await db.exec("select public.set_notice_read('school/1', false)");
      const second = await state();
      await db.exec("select public.set_notice_read('school/1', true)");
      const third = await state();
      assert.ok(first.read_at && third.read_at);
      assert.equal(second.read_at, null);
      assert.ok(BigInt(first.read_rev) > 0n);
      assert.ok(BigInt(second.read_rev) > BigInt(first.read_rev));
      assert.ok(BigInt(third.read_rev) > BigInt(second.read_rev));
      assert.equal((await db.query("select prosecdef from pg_proc where oid='public.set_notice_read(text,boolean)'::regprocedure")).rows[0].prosecdef, false);
    });
    await t.test('saving changes neither read_at nor read_rev; saving alone creates no version', async () => {
      const before = await state();
      await db.exec("select public.set_notice_saved('school/1', true)");
      const after = await state();
      assert.deepEqual([after.read_at, after.read_rev], [before.read_at, before.read_rev]);
      assert.equal(after.is_saved, true);
      await db.exec("select public.set_notice_saved('school/2', true)");
      assert.equal((await state('school/2')).read_rev, null);
    });
    await t.test('explicit unread establishes an unknown version and repeating unread is a no-op', async () => {
      await db.exec("select public.set_notice_read('school/2', false)");
      const before = await state('school/2');
      assert.ok(BigInt(before.read_rev) > 0n);
      await db.exec("select public.set_notice_read('school/2', false)");
      assert.deepEqual(await state('school/2'), before);
      await db.exec("select public.set_notice_read('school/3', false)");
      assert.ok(BigInt((await state('school/3')).read_rev) > 0n);
      await assert.rejects(db.exec("select public.set_notice_read('school/1', null)"), /required/);
    });
    await t.test('authenticated users can access only their rows; anonymous calls stay denied', async () => {
      assert.equal((await db.query(`select * from user_notice_states where user_id='${b}'`)).rows.length, 0);
      assert.equal((await db.query(`update user_notice_states set read_rev=999 where user_id='${b}' returning *`)).rows.length, 0);
      assert.equal((await db.query(`delete from user_notice_states where user_id='${b}' returning *`)).rows.length, 0);
      await assert.rejects(db.exec(`insert into user_notice_states(user_id,notice_id,read_rev) values ('${b}','school/2',1)`), /row-level security/);
      await assert.rejects(db.exec(`update user_notice_states set user_id='${b}' where user_id='${a}'`), /row-level security/);
      await db.exec(`set request.jwt.claim.sub = '${b}'`);
      assert.deepEqual(await state(), { read_at: null, read_rev: null, is_saved: true });
      await db.exec('reset role; set role anon');
      await assert.rejects(db.exec('select * from user_notice_states'), /permission denied/);
      await assert.rejects(db.exec("select public.set_notice_read('school/1', true)"), /permission denied/);
    });
    await t.test('documented function-only rollback preserves the column, rows and grants, and can be reapplied', async () => {
      const previous = await readFile(new URL('../../supabase/migrations/20261107051000_notice_state_operations.sql', import.meta.url), 'utf8');
      const start = previous.indexOf('create function public.set_notice_read(');
      const rollback = previous.slice(start, previous.indexOf('$$;', start) + 3).replace('create function', 'create or replace function');
      await db.exec(`reset role; ${rollback}; set role authenticated; set request.jwt.claim.sub = '${a}'`);
      const before = await state();
      await db.exec("select public.set_notice_read('school/1', false)");
      const unread = await state();
      assert.equal(unread.read_at, null);
      assert.equal(unread.read_rev, before.read_rev, 'rollback keeps the observed revision, but legacy writes do not advance it');
      assert.equal(unread.is_saved, before.is_saved);
      const grants = (await db.query(`select has_function_privilege('anon', 'public.set_notice_read(text,boolean)', 'execute') as anon,
        has_function_privilege('authenticated', 'public.set_notice_read(text,boolean)', 'execute') as authenticated`)).rows[0];
      assert.deepEqual(grants, { anon: false, authenticated: true });
      await db.exec(`reset role; ${migration}; set role authenticated; set request.jwt.claim.sub = '${a}'`);
      await db.exec("select public.set_notice_read('school/1', true)");
      const restored = await state();
      assert.ok(restored.read_at);
      assert.ok(BigInt(restored.read_rev) > BigInt(before.read_rev));
      assert.equal(restored.is_saved, before.is_saved);
    });
  } finally { await db.close(); }
});
