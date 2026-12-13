import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const MIGRATIONS = ['20261107030000_public_notices.sql', '20261107050000_user_notice_states.sql', '20261107051000_notice_state_operations.sql', '20261212200000_read_change_version.sql', '20261213120000_saved_no_stale_revive.sql', '20261213130000_read_no_stale_revive.sql', '20261213140000_offline_replay_guard.sql', '20261213150000_saved_version.sql'];

test('old set_notice_read cannot turn an explicit unread back into read; v2 can; never-read rows stay readable', async (t) => {
  const db = new PGlite();
  const a = '00000000-0000-0000-0000-000000000001';
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth to authenticated;
      insert into auth.users values ('${a}');`);
    for (const name of MIGRATIONS) await db.exec(await readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8'));
    await db.exec(`insert into platform_sources(id,name,url) values ('school','학교','https://www.skku.edu/notice');
      insert into platform_notices(id,source_id,article_no,title,url,posted_on,first_seen)
      select 'school/' || n, 'school', n::text, '공지', 'https://www.skku.edu/notice', '2026-11-01', now() from generate_series(1,4) n;
      insert into user_notice_states(user_id,notice_id,is_saved) values ('${a}','school/4',true);`);
    await db.exec(`set role authenticated; set request.jwt.claim.sub = '${a}'`);
    const row = async (id) => (await db.query('select read_at, read_rev, is_saved from user_notice_states where notice_id=$1', [id])).rows[0];

    await t.test('read → unread (other device) → stale old-bundle read upload stays unread', async () => {
      await db.exec("select public.set_notice_read_v2('school/1', true)");
      await db.exec("select public.set_notice_read_v2('school/1', false)");
      const unread = await row('school/1');
      assert.equal(unread.read_at, null);
      await db.exec("select public.set_notice_read('school/1', true)");   // 옛 번들의 낡은 읽음 목록 업로드
      const after = await row('school/1');
      assert.equal(after.read_at, null, 'the explicit unread survives');
      assert.equal(after.read_rev, unread.read_rev, 'and its version does not advance');
    });
    await t.test('the new RPC can read it again on purpose, then the old RPC works normally', async () => {
      await db.exec("select public.set_notice_read_v2('school/1', true)");
      assert.ok((await row('school/1')).read_at);
      await db.exec("select public.set_notice_read('school/1', true)");   // 이미 읽음: 읽은 시각 갱신은 그대로
      assert.ok((await row('school/1')).read_at);
    });
    await t.test('a never-read or saved-only row (no version) can still be read by the old RPC', async () => {
      assert.equal((await row('school/4')).read_rev, null);
      await db.exec("select public.set_notice_read('school/4', true)");
      assert.ok((await row('school/4')).read_at);
      assert.equal((await row('school/4')).is_saved, true, 'saved state is untouched');
      await db.exec("select public.set_notice_read('school/2', true)");   // 행이 없던 공지
      assert.ok((await row('school/2')).read_at);
    });
    await t.test('old RPC can still mark unread and repeated unread is a no-op', async () => {
      await db.exec("select public.set_notice_read('school/2', false)");
      const first = await row('school/2');
      assert.equal(first.read_at, null);
      await db.exec("select public.set_notice_read('school/2', false)");
      assert.deepEqual(await row('school/2'), first);
      await assert.rejects(db.exec("select public.set_notice_read('school/2', null)"), /required/);
    });
    await t.test('anonymous callers stay denied and both functions are invoker-only', async () => {
      await db.exec('reset role');
      for (const sig of ['set_notice_read(text,boolean)', 'set_notice_read_v2(text,boolean,bigint)']) {
        const r = (await db.query(`select prosecdef, has_function_privilege('anon', '${sig}', 'execute') anon, has_function_privilege('authenticated', '${sig}', 'execute') auth from pg_proc where oid='public.${sig}'::regprocedure`)).rows[0];
        assert.deepEqual([r.prosecdef, r.anon, r.auth], [false, false, true], sig);
      }
    });
  } finally { await db.close(); }
});
