import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const MIGRATIONS = ['20261107030000_public_notices.sql', '20261107050000_user_notice_states.sql', '20261107051000_notice_state_operations.sql', '20261212200000_read_change_version.sql', '20261213120000_saved_no_stale_revive.sql', '20261213140000_offline_replay_guard.sql', '20261213150000_saved_version.sql'];

test('old set_notice_saved cannot revive a removed save, v2 can, and read-only rows stay savable', async (t) => {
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
    for (const name of MIGRATIONS) await db.exec(await readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8'));
    await db.exec(`insert into platform_sources(id,name,url) values ('school','학교','https://www.skku.edu/notice');
      insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
      select 'school/' || n, 'school', n::text, '공지', 'https://www.skku.edu/notice', '2026-11-01', now() from generate_series(1,4) n;
      insert into user_notice_states(user_id,notice_id,read_at) values ('${a}','school/3','2026-11-01T00:00:00Z');`);
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${a}'`);
    const row = async (id) => (await db.query('select is_saved, saved_removed_at from user_notice_states where notice_id=$1', [id])).rows[0];

    await t.test('save → remove → old-bundle re-upload stays removed', async () => {
      await db.exec("select public.set_notice_saved('school/1', true)");
      assert.equal((await row('school/1')).is_saved, true);
      await db.exec("select public.set_notice_saved('school/1', false)");
      assert.equal((await row('school/1')).is_saved, false);
      assert.ok((await row('school/1')).saved_removed_at);
      await db.exec("select public.set_notice_saved('school/1', true)");   // 옛 번들의 낡은 목록 업로드
      assert.equal((await row('school/1')).is_saved, false, 'the removal survives a stale upload');
      assert.ok((await row('school/1')).saved_removed_at);
    });
    await t.test('the new RPC re-saves on purpose and clears the removal mark; the old RPC then works again', async () => {
      await db.exec("select public.set_notice_saved_v2('school/1', true)");
      assert.deepEqual([(await row('school/1')).is_saved, (await row('school/1')).saved_removed_at], [true, null]);
      await db.exec("select public.set_notice_saved('school/1', false)");
      await db.exec("select public.set_notice_saved_v2('school/1', false)");
      await db.exec("select public.set_notice_saved_v2('school/1', true)");
      assert.equal((await row('school/1')).is_saved, true);
    });
    await t.test('a read-only row is not a removal: the old RPC can save it', async () => {
      assert.equal((await row('school/3')).saved_removed_at, null);
      await db.exec("select public.set_notice_saved('school/3', true)");
      assert.equal((await row('school/3')).is_saved, true);
    });
    await t.test('removing something never saved here still records the removal; old uploads cannot revive it', async () => {
      await db.exec("select public.set_notice_saved('school/2', false)");
      assert.ok((await row('school/2')).saved_removed_at);
      await db.exec("select public.set_notice_saved('school/2', true)");
      assert.equal((await row('school/2')).is_saved, false);
    });
    await t.test('the guard does not touch read state and the mark is per user', async () => {
      await db.exec(`set request.jwt.claim.sub = '${b}'`);
      await db.exec("select public.set_notice_saved('school/1', true)");   // 다른 사용자의 표지는 상관없다
      assert.equal((await row('school/1')).is_saved, true);
      await db.exec(`set request.jwt.claim.sub = '${a}'`);
      assert.equal((await db.query("select read_at is not null as r from user_notice_states where notice_id='school/3'")).rows[0].r, true);
    });
    await t.test('anonymous callers stay denied and both functions are invoker-only', async () => {
      await db.exec('reset role');
      for (const sig of ['set_notice_saved(text,boolean)', 'set_notice_saved_v2(text,boolean,timestamptz,bigint)']) {
        const r = (await db.query(`select prosecdef, has_function_privilege('anon', '${sig}', 'execute') anon, has_function_privilege('authenticated', '${sig}', 'execute') auth from pg_proc where oid='public.${sig}'::regprocedure`)).rows[0];
        assert.deepEqual([r.prosecdef, r.anon, r.auth], [false, false, true], sig);
      }
    });
  } finally { await db.close(); }
});
